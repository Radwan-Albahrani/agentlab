// 0019_route_person: tasks may be routed by 'person'. Every task keeps its route, its indexes and its ledger items.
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

const dir = mkdtempSync(join(tmpdir(), 'companion-route-person-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const INDEXES = "select name, sql from sqlite_master where type = 'index' and tbl_name = 'tasks' order by name";

test('existing tasks keep their route, indexes and items, and may then be routed by person', () => {
  const path = join(dir, 'companion.db');
  const old = new Database(path, { create: true });
  old.run('pragma foreign_keys = on');
  migrate(
    drizzle({ client: old }),
    COMPANION_MIGRATIONS.slice(
      0,
      COMPANION_MIGRATIONS.findIndex((m) => m.name === '0019_route_person'),
    ),
  );
  const meta = old.query('insert into meta (key, value, at_ms) values (?, ?, ?)');
  for (const step of [FOLD_STEP, COLUMNS_STEP, POLLS_PULLS_STEP]) meta.run(step, '{}', 1000);
  old.run(
    "insert into tasks (id, route_by, route_why, created_ms, updated_ms) values ('a', 'named', 'x', 1, 2), ('b', '', '', 3, 4)",
  );
  old.run(
    "insert into ledger_items (id, task_id, seq, kind, state, at_ms, updated_ms, data) values ('i', 'a', 1, 'message', 'sent', 1, 2, '{}')",
  );
  expect(() => old.run("update tasks set route_by = 'person' where id = 'b'")).toThrow('CHECK');
  const indexes = old.query(INDEXES).all();
  old.close();

  openCompanionDb(path).client.close();
  const db = new Database(path);
  try {
    expect(db.query('select id, route_by, route_why from tasks order by id').all()).toEqual([
      { id: 'a', route_by: 'named', route_why: 'x' },
      { id: 'b', route_by: '', route_why: '' },
    ]);
    expect(db.query(INDEXES).all()).toEqual(indexes);
    expect(db.query('select count(*) as n from ledger_items').all()).toEqual([{ n: 1 }]);
    db.run("update tasks set route_by = 'person' where id = 'b'");
    expect(() => db.run("update tasks set route_by = 'elsewhere' where id = 'b'")).toThrow('CHECK');
    expect(db.query('pragma integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  } finally {
    db.close();
  }
});
