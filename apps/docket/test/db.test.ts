// docket.db: created 0600 with its folder 0700, migrated at start, opened again without change, and copied aside before
// a migration runs on a database that already exists.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/index.ts';
import { boards } from '../src/db/schema.ts';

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
});
