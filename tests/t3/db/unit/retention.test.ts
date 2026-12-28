// What T3's database says of each chat for the retention of old ones: lineage, last activity, and what still needs it.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { retentionChats } from '#packages/t3/src/db/retention.ts';
import { readSync } from '#tests/support/t3/read.ts';

const NOW = Date.parse('2026-11-15T12:00:00Z');
const at = (day: number): string => `2026-10-${String(day).padStart(2, '0')}T00:00:00Z`;

let dir = '';
let path = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 't3-retention-'));
  path = join(dir, 'statev2.sqlite');
  const db = new Database(path);
  db.run(`create table projection_projects (project_id text primary key, title text, workspace_root text, deleted_at text);
  create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
    runtime_mode text, created_at text, updated_at text, archived_at text, deleted_at text, payload_json text not null);
  create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
    requested_at text, completed_at text, payload_json text);
  create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
    role text, streaming integer, created_at text, payload_json text not null);
  create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key,
    thread_id text not null, kind text, status text, created_at text, payload_json text not null);
  create table scheduled_tasks (task_id text primary key, thread_id text, enabled integer, title text, next_run_at text);
  create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
    run_id text, ordinal integer, type text, status text, payload_json text not null);
  create table orchestration_v2_projection_subagents (subagent_id text primary key, thread_id text not null,
    child_thread_id text, origin text not null, status text not null, started_at text, completed_at text,
    payload_json text);
  create table orchestration_v2_projection_provider_threads (provider_thread_id text primary key, thread_id text,
    payload_json text not null);
  create table peer_environment_links (environment_id text primary key, last_reached_at text, last_error text);`);
  const thread = (id: string, payload: object = {}, deleted: string | null = null): void => {
    db.run(
      `insert into orchestration_v2_projection_threads (thread_id, created_at, updated_at, deleted_at, payload_json)
       values (?, ?, ?, ?, ?)`,
      [id, at(1), at(2), deleted, JSON.stringify(payload)],
    );
  };
  const run = (thread: string, status: string, ended: string | null): void => {
    db.run('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, ?)', [
      `run-${thread}`,
      thread,
      status,
      at(3),
      ended,
      '{}',
    ]);
  };
  const pr = (number: number, state: string, more: object = {}) => ({
    repository: 'example/app',
    number,
    source: 'created',
    snapshot: state ? { state } : null,
    ...more,
  });
  thread('lead', { pinnedAt: at(2) });
  thread('helper', { lineage: { parentThreadId: 'lead', relationshipToParent: 'subagent' } });
  thread('side', { lineage: { parentThreadId: 'lead', sideChat: true } });
  thread('fork', { forkedFrom: { type: 'run', threadId: 'helper' } });
  thread('gone', {}, at(2));
  thread('running');
  thread('asking');
  thread('open-pr', { pullRequests: [pr(1, 'open')] });
  thread('unknown-pr', { branchPullRequest: { repository: 'example/app', number: 2 } });
  thread('merged-pr', {
    pullRequests: [pr(3, 'merged')],
    linkedPullRequest: { repository: 'Example/App', number: 3 },
  });
  // its own record holds no state: another chat of the same pull request, even a deleted one, says it is merged
  thread('branch-merged', { branchPullRequest: { repository: 'example/app', number: 3 } });
  thread('stale-open', { pullRequests: [pr(4, 'open')] });
  thread('deleted-merged', { pullRequests: [pr(4, 'merged')] }, at(2));
  thread('scheduled');
  thread('snoozed', { snoozedUntil: '2026-12-01T00:00:00Z', archivedAt: at(2) });
  run('helper', 'completed', at(9));
  run('running', 'running', null);
  db.run(`insert into orchestration_v2_projection_messages values ('m', 'helper', null, 'user', 0, '${at(20)}', '{}')`);
  db.run(`insert into orchestration_v2_projection_runtime_requests values ('q', 'asking', 'x', 'pending', '', '{}')`);
  db.run(`insert into scheduled_tasks (task_id, thread_id, enabled) values ('t', 'scheduled', 1)`);
  db.close();
});
afterAll(() => {
  rmSync(dir, { recursive: true });
});

const read = (ids?: string[]) => readSync(path, (t3) => retentionChats(t3, '/w/checks', NOW, ids));

test('every chat T3 has, with why T3 still needs it', () => {
  const got = new Map(read().map((c) => [c.id, c]));
  expect(got.has('gone')).toBe(false);
  expect(Object.fromEntries([...got.values()].filter((c) => c.hold).map((c) => [c.id, c.hold]))).toEqual({
    running: 'running',
    asking: 'waiting on you',
    'open-pr': 'pull request open',
    'unknown-pr': 'pull request open',
    scheduled: 'scheduled task',
    snoozed: 'snoozed',
  });
  expect(got.get('lead')).toMatchObject({ pinned: true, helper: false, archived: false, parents: [] });
  expect(got.get('helper')).toMatchObject({ helper: true, parents: ['lead'], quietSince: Date.parse(at(9)) });
  expect(got.get('side')).toMatchObject({ sideChat: true, helper: false });
  expect(got.get('fork')?.parents).toEqual(['helper']);
  expect(got.get('snoozed')?.archived).toBe(true);
});

test('a quiet chat that waits for something is held, and let go once it no longer does', () => {
  const db = new Database(path);
  const before = new Date(NOW - 60_000).toISOString();
  db.run(
    `insert into orchestration_v2_projection_threads (thread_id, created_at, updated_at, payload_json)
     values ('waits', '${before}', '${before}', '{}')`,
  );
  db.run(`insert into orchestration_v2_projection_runs values ('run-waits', 'waits', 'completed', ?, ?, '{}')`, [
    before,
    before,
  ]);
  db.run(`insert into orchestration_v2_projection_provider_threads values ('p', 'waits', ?)`, [
    JSON.stringify({ pendingBackgroundTasks: [{ description: 'the tests' }], updatedAt: before }),
  ]);
  const hold = () => read().find((c) => c.id === 'waits')?.hold;
  try {
    expect(hold()).toBe('waiting for something');
    db.run('delete from orchestration_v2_projection_provider_threads');
    expect(hold()).toBeFalsy();
  } finally {
    db.run('delete from orchestration_v2_projection_provider_threads');
    db.run("delete from orchestration_v2_projection_runs where thread_id = 'waits'");
    db.run("delete from orchestration_v2_projection_threads where thread_id = 'waits'");
    db.close();
  }
});

test('asked about one chat: its family alone, the messages read too', () => {
  const got = read(['helper']);
  expect(got.map((c) => c.id).toSorted()).toEqual(['fork', 'helper', 'lead']);
  expect(got.find((c) => c.id === 'helper')?.quietSince).toBe(Date.parse(at(20)));
});
