// The sessions T3's chats use, as its database holds them.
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

test("a chat's session is its provider's own id; one that has none yet is left out", () => {
  const path = join(dir, 'statev2.sqlite');
  const db = new Database(path);
  db.run(`create table orchestration_v2_projection_provider_threads (provider_thread_id text primary key,
    thread_id text, status text not null, payload_json text not null)`);
  const add = (id: string, status: string, nativeThreadRef: object | null): void => {
    db.run('insert into orchestration_v2_projection_provider_threads values (?, ?, ?, ?)', [
      id,
      `chat-${id}`,
      status,
      JSON.stringify({ id, nativeThreadRef }),
    ]);
  };
  add('p1', 'active', { driver: 'claudeAgent', nativeId: 'session-1' });
  add('p2', 'closed', { driver: 'codex', nativeId: 'session-2' });
  add('p3', 'idle', null);
  db.close();
  expect(readSync(path, (t3) => sessions(t3)).toSorted()).toEqual(['session-1', 'session-2']);
});
