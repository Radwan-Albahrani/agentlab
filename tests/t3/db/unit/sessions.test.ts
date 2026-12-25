// The sessions T3's chats use and whose chats they are, as its database holds them.
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessions } from '#packages/t3/src/db/worktrees.ts';
import { readSync } from '#tests/support/t3/read.ts';

const dir = mkdtempSync(join(tmpdir(), 't3-sessions-'));
afterAll(() => {
  rmSync(dir, { recursive: true });
});

test("a session belongs to a person's chat, to helpers or deleted chats alone, or to neither", () => {
  const path = join(dir, 'statev2.sqlite');
  const db = new Database(path);
  db.run(`create table orchestration_v2_projection_provider_threads (provider_thread_id text primary key,
    thread_id text, status text not null, payload_json text not null)`);
  db.run(`create table orchestration_v2_projection_threads (thread_id text primary key, project_id text,
    title text, created_at text, updated_at text, archived_at text, deleted_at text, payload_json text not null)`);
  const chat = (id: string, payload: object, deleted: string | null = null, archived: string | null = null): void => {
    db.run(
      'insert into orchestration_v2_projection_threads (thread_id, deleted_at, archived_at, payload_json) values (?, ?, ?, ?)',
      [id, deleted, archived, JSON.stringify(payload)],
    );
  };
  const uses = (thread: string, nativeId: string | null): void => {
    db.run('insert into orchestration_v2_projection_provider_threads values (?, ?, ?, ?)', [
      `${thread}-${nativeId}`,
      thread,
      'idle',
      JSON.stringify({ nativeThreadRef: nativeId && { driver: 'claudeAgent', nativeId } }),
    ]);
  };
  const subagent = { createdBy: 'agent', lineage: { relationshipToParent: 'subagent' } };
  chat('mine', { createdBy: 'user' });
  chat('put away', { createdBy: 'agent' }, null, '2026-12-01T00:00:00Z'); // archived: opened again, it goes on
  chat('deleted', { createdBy: 'user' }, '2026-12-01T00:00:00Z');
  chat('review', { createdBy: 'agent' });
  chat('helper', subagent);
  chat('inside', { ...subagent, createdBy: 'user' }); // a subagent in the person's own session
  uses('mine', 's-mine');
  uses('put away', 's-archived');
  uses('deleted', 's-deleted');
  uses('review', 's-review');
  uses('helper', 's-helper');
  uses('inside', 's-mine');
  uses('nobody', 's-nobody');
  uses('review', null); // none yet
  db.close();
  const got = readSync(path, (t3) => sessions(t3));
  expect(got.all.toSorted()).toEqual(['s-archived', 's-deleted', 's-helper', 's-mine', 's-nobody', 's-review']);
  expect(got.own.toSorted()).toEqual(['s-archived', 's-mine']);
  expect(got.helpers.toSorted()).toEqual(['s-deleted', 's-helper']);
});
