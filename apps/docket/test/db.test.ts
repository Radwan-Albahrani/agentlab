// docket.db: created 0600 with its folder 0700, migrated at start, opened again without change, and copied aside before
// a migration runs on a database that already exists.
import { describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, openDb } from '../src/db/index.ts';
import { boards, comments } from '../src/db/schema.ts';

describe('the database', () => {
  test('a new one is made private and migrated; opening it again changes nothing and copies nothing', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'docket-db-')), 'docket');
    const path = join(dir, 'docket.db');
    const db = openDb(path, 1);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(db.select().from(boards).all()).toEqual([]);
    db.$client.close();
    openDb(path, 2).$client.close();
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });

  test('an existing database with a migration pending is copied aside (0600) first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    const path = join(dir, 'docket.db');
    writeFileSync(path, ''); // an empty file is an empty SQLite database, with every migration still to run
    const db = openDb(path, 7);
    expect(db.select().from(boards).all()).toEqual([]);
    db.$client.close();
    expect(readdirSync(join(dir, 'backups'))).toEqual(['docket-7.db']);
    expect(statSync(join(dir, 'backups', 'docket-7.db')).mode & 0o777).toBe(0o600);
  });

  test('one made by the first migration gains the later ones with its rows kept, copied aside first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    const first = join(dir, 'first');
    const [init] = readdirSync(MIGRATIONS).sort();
    cpSync(join(MIGRATIONS, init ?? ''), join(first, init ?? ''), { recursive: true });
    const path = join(dir, 'docket.db');
    const old = openDb(path, 1, first);
    old.$client.run(
      `insert into comments (id, issue, parent, body, author, created, edited, deleted, mentions, linearId)
       values ('c1', 'i1', '', 'kept', '{"kind":"person","email":"sara@example.com"}', 5, 0, 0, '[]', 'lc-1')`,
    );
    old.$client.close();
    const db = openDb(path, 2);
    expect(db.select().from(comments).all()).toMatchObject([
      { id: 'c1', body: 'kept', linearId: 'lc-1', linearPending: '', shared: false },
    ]);
    db.$client.close();
    expect(readdirSync(join(dir, 'backups'))).toEqual(['docket-2.db']);
  });
});
