// What a chat with nothing running waits on: each kind while it waits, and once it no longer does.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stamp } from '#packages/t3/src/db/index.ts';
import { readSync } from '#tests/support/t3/read.ts';
import { waitingOn, waitsOf } from '#packages/t3/src/db/waiting.ts';
import { longWaitNote, waitedLong } from '@agentlab/core/bridge';
import { HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';

const DDL = `
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text, payload_json text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
create table orchestration_v2_projection_subagents (subagent_id text primary key, thread_id text not null,
  child_thread_id text, origin text not null, status text not null, started_at text, completed_at text,
  payload_json text);
create table orchestration_v2_projection_provider_threads (provider_thread_id text primary key, thread_id text,
  payload_json text not null);
create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text not null,
  kind text, status text, created_at text, payload_json text not null);
create table scheduled_tasks (task_id text primary key, thread_id text, enabled integer, title text, next_run_at text);
create table peer_environment_links (environment_id text primary key, last_reached_at text, last_error text);
`;

const END = 1_800_000_000_000; // when the lead's turn ended
let dir = '';
let path = '';
let db: Database;

const chat = (id: string, payload: unknown = {}, title = id) =>
  db.run(
    'insert into orchestration_v2_projection_threads (thread_id, title, created_at, updated_at, payload_json) values (?, ?, ?, ?, ?)',
    [id, title, stamp(END - HOUR_MS), stamp(END), JSON.stringify(payload)],
  );
const run = (thread: string, status = 'completed', done: number | null = END, payload: unknown = {}) =>
  db.run('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, ?)', [
    `${thread}-${status}-${String(done)}`,
    thread,
    status,
    stamp(END - MINUTE_MS),
    done === null ? null : stamp(done),
    JSON.stringify(payload),
  ]);
const read = (after = MINUTE_MS, restart = 0) =>
  readSync(path, (t3) => waitingOn(t3, 'lead', { now: END + after, restart }));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 't3-waiting-'));
  path = join(dir, 'statev2.sqlite');
  db = new Database(path);
  db.run(DDL);
  chat('lead');
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const helper = (status: string) => {
  chat('kid', { lineage: { parentThreadId: 'lead', rootThreadId: 'lead' } }, 'the phone tests');
  run('kid', 'completed', END - MINUTE_MS);
  db.run(
    "insert into orchestration_v2_projection_subagents (subagent_id, thread_id, child_thread_id, origin, status) values ('s', 'lead', 'kid', 'app_owned', ?)",
    [status],
  );
};

const remote = (environment: string, status = 'running') =>
  db.run('insert into orchestration_v2_projection_subagents values (?, ?, null, ?, ?, ?, null, ?)', [
    'r',
    'lead',
    'app_owned',
    status,
    stamp(END),
    JSON.stringify({ title: 'device QA', remoteChild: { threadId: 'far', environmentId: environment } }),
  ]);
const link = (error: string | null, reached: number) =>
  db.run("insert into peer_environment_links values ('there', ?, ?)", [stamp(reached), error]);

test('a long wait is worth one note to its owner, which says nothing failed; some kinds never are', () => {
  const since = END;
  const helpers = { kind: 'helper' as const, label: 'the phone tests', since };
  expect(waitedLong(helpers, since + 3 * HOUR_MS - 1)).toBe(false);
  expect(waitedLong(helpers, since + 3 * HOUR_MS)).toBe(true);
  expect(waitedLong({ kind: 'question', label: 'an answer', since }, since + 30 * HOUR_MS)).toBe(false);
  expect(longWaitNote(helpers)).toContain('Still waiting for the phone tests. Nothing has failed.');
});

describe('what a quiet chat waits on', () => {
  test('nothing: a turn that ended with nothing pending', () => {
    run('lead');
    expect(read()).toBeNull();
  });

  test('a helper between its turns, until T3 has its result or it is silent too long', () => {
    run('lead');
    helper('running');
    expect(read()).toMatchObject({ kind: 'helper', label: 'the phone tests' });
    expect(read(7 * HOUR_MS)).toBeNull();
    db.run("update orchestration_v2_projection_subagents set status = 'completed'");
    expect(read()).toBeNull();
  });

  test('a helper’s helper, at any depth', () => {
    run('lead');
    helper('completed');
    chat('grandkid', { lineage: { parentThreadId: 'kid', rootThreadId: 'lead' } });
    run('grandkid', 'running', null);
    expect(read()).toMatchObject({ kind: 'helper' });
  });

  test('only linked machines still going is told apart: not while a helper or a command works here', () => {
    const linked = () => readSync(path, (t3) => waitsOf(t3, 'lead', { now: END + MINUTE_MS })).linked;
    run('lead');
    remote('there');
    link(null, END);
    expect(linked()).toBe(true);
    db.run('insert into orchestration_v2_projection_provider_threads values (?, ?, ?)', [
      'p',
      'lead',
      JSON.stringify({ pendingBackgroundTasks: [{ description: 'the test suite' }], updatedAt: stamp(END) }),
    ]);
    expect(linked()).toBe(false); // QA also runs here
    db.run('delete from orchestration_v2_projection_provider_threads');
    helper('running');
    expect(linked()).toBe(false); // a helper here is between its turns
  });

  test('a helper on a linked machine, unless that machine is unlinked or long unreachable', () => {
    run('lead');
    remote('there');
    expect(read()).toBeNull(); // unlinked
    link(null, END);
    expect(read()).toMatchObject({ kind: 'helper', label: 'device QA' });
    db.run('update peer_environment_links set last_error = ?', ['no route']);
    expect(read(MINUTE_MS)).toMatchObject({ kind: 'helper' });
    expect(read(2 * HOUR_MS)).toBeNull();
  });

  test('a background command it waits on, not a server it left running or one a restart killed', () => {
    run('lead');
    db.run('insert into orchestration_v2_projection_provider_threads values (?, ?, ?)', [
      'p',
      'lead',
      JSON.stringify({ pendingBackgroundTasks: [{ description: 'the emulator run' }], updatedAt: stamp(END) }),
    ]);
    expect(read()).toMatchObject({ kind: 'background', label: 'the emulator run' });
    expect(read(7 * HOUR_MS)).toBeNull();
    expect(read(MINUTE_MS, END + 1)).toBeNull();
    db.run('update orchestration_v2_projection_provider_threads set payload_json = ?', [
      JSON.stringify({ pendingBackgroundTasks: [{ awaited: false }], updatedAt: stamp(END) }),
    ]);
    expect(read()).toBeNull();
  });

  test('a pull request T3 watches, until the watch ends', () => {
    run('lead');
    const watched = (watch: unknown) =>
      db.run("update orchestration_v2_projection_threads set payload_json = ? where thread_id = 'lead'", [
        JSON.stringify({ pullRequests: [{ number: 7, watch }] }),
      ]);
    watched({ startedAt: stamp(END) });
    expect(read()).toMatchObject({ kind: 'pr', label: 'pull request #7' });
    watched(null);
    expect(read()).toBeNull();
  });

  test('a scheduled task that comes back to it, until it is off', () => {
    run('lead');
    db.run("insert into scheduled_tasks values ('t', 'lead', 1, 'the nightly look', ?)", [stamp(END + HOUR_MS)]);
    expect(read()).toMatchObject({ kind: 'schedule', label: 'the nightly look', until: END + HOUR_MS });
    db.run('update scheduled_tasks set enabled = 0');
    expect(read()).toBeNull();
  });

  test('a question or approval open to a person', () => {
    run('lead', 'waiting', null);
    db.run(
      "insert into orchestration_v2_projection_runtime_requests values ('q', 'lead', 'user_input', 'pending', ?, '{}')",
      [stamp(END)],
    );
    expect(read()).toMatchObject({ kind: 'question' });
    db.run("update orchestration_v2_projection_runtime_requests set status = 'resolved'");
    expect(read()).toBeNull(); // its run is going again
  });

  test('a usage limit until its reset', () => {
    run('lead', 'completed');
    db.run(
      "insert into orchestration_v2_projection_turn_items values ('i', 'lead', ?, 1, 'assistant_message', '', ?)",
      [`lead-completed-${END}`, JSON.stringify({ text: "You've hit your usage limit" })],
    );
    expect(read()).toMatchObject({ kind: 'limit' });
    expect(read(6 * HOUR_MS)).toBeNull();
  });

  test('a message T3 holds, for a while', () => {
    run('lead');
    run('lead', 'queued', null, { queueHeld: true });
    expect(read()).toMatchObject({ kind: 'queued' });
    expect(read(7 * HOUR_MS)).toBeNull();
  });

  test('a restart’s cut T3 carries on, not an owner’s stop', () => {
    run('lead', 'interrupted', END);
    expect(read(MINUTE_MS, END + 1000)).toMatchObject({ kind: 'restart' });
    expect(read(20 * MINUTE_MS, END + 1000)).toBeNull();
    expect(read(20 * MINUTE_MS, END - HOUR_MS)).toBeNull();
  });
});
