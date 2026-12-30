// 0020_paused_offline: a turn may wait for the internet. Every task keeps the reason it was already waiting for.
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { COLUMNS_STEP, POLLS_PULLS_STEP } from '#packages/platform/src/companion/columns.ts';
import { FOLD_STEP } from '#packages/platform/src/companion/fold.ts';
import { COMPANION_MIGRATIONS } from '#packages/platform/src/companion/migrations.ts';
import { openCompanionDb } from '#packages/platform/src/companion/store.ts';

const dir = mkdtempSync(join(tmpdir(), 'companion-paused-offline-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('existing pauses are kept, and a task may then be paused for the internet', () => {
  const path = join(dir, 'companion.db');
  const old = new Database(path, { create: true });
  const at = COMPANION_MIGRATIONS.findIndex((m) => m.name === '0020_paused_offline');
  migrate(drizzle({ client: old }), COMPANION_MIGRATIONS.slice(0, at));
  const meta = old.query('insert into meta (key, value, at_ms) values (?, ?, ?)');
  for (const step of [FOLD_STEP, COLUMNS_STEP, POLLS_PULLS_STEP]) meta.run(step, '{}', 1000);
  old.run("insert into tasks (id, paused_why, created_ms, updated_ms) values ('a', 'slot', 1, 2), ('b', null, 3, 4)");
  expect(() => old.run("update tasks set paused_why = 'offline' where id = 'b'")).toThrow('CHECK');
  old.close();

  openCompanionDb(path).client.close();
  const db = new Database(path);
  try {
    expect(db.query('select id, paused_why from tasks order by id').all()).toEqual([
      { id: 'a', paused_why: 'slot' },
      { id: 'b', paused_why: null },
    ]);
    db.run("update tasks set paused_why = 'offline' where id = 'b'");
    expect(() => db.run("update tasks set paused_why = 'elsewhere' where id = 'b'")).toThrow('CHECK');
  } finally {
    db.close();
  }
});
