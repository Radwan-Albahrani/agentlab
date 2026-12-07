// docket.db: created 0600 with its folder 0700, migrated at start, opened again without change, and copied aside before
// a migration runs on a database that already exists.
import { describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_PIPELINE, LINEAR_OFF } from '../src/boards.ts';
import { MIGRATIONS, openDb } from '../src/db/index.ts';
import { boards, comments, runs } from '../src/db/schema.ts';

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

  test('a board still at the old default of one run at once moves to three; one set otherwise keeps its number', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    const before = join(dir, 'before');
    const all = readdirSync(MIGRATIONS).sort();
    for (const m of all.slice(0, all.indexOf('20261206143514_wip_three'))) {
      cpSync(join(MIGRATIONS, m), join(before, m), { recursive: true });
    }
    const path = join(dir, 'docket.db');
    const old = openDb(path, 1, before);
    const pipeline = { ...DEFAULT_PIPELINE, repo: 'acme/app' };
    const board = { kind: 'team', name: 'B', owner: 'sara@example.com', linear: LINEAR_OFF, created: 1 } as const;
    for (const [id, wip] of [
      ['one', 1],
      ['two', 2],
      ['five', 5],
    ] as const) {
      old
        .insert(boards)
        .values({ ...board, id, key: id.toUpperCase(), pipeline: { ...pipeline, wip } })
        .run();
    }
    old.$client.close();
    const db = openDb(path, 2);
    const rows = db.select().from(boards).all();
    expect(Object.fromEntries(rows.map((b) => [b.id, b.pipeline.wip]))).toEqual({ one: 3, two: 2, five: 5 });
    expect(rows.find((b) => b.id === 'one')?.pipeline).toEqual({ ...pipeline, wip: 3 });
    db.$client.close();
  });

  test('halts saved with their agent’s seconds are in ms, and a stopped run’s chats read halted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    try {
      const before = join(dir, 'before');
      const all = readdirSync(MIGRATIONS).sort();
      for (const m of all.slice(0, all.indexOf('20261207154128_run_halt_repair'))) {
        cpSync(join(MIGRATIONS, m), join(before, m), { recursive: true });
      }
      const path = join(dir, 'docket.db');
      const old = openDb(path, 1, before);
      const insert = (id: string, stage: string, halt: string | null) =>
        old.$client.run(
          `insert into runs (id, issue, agent, attempt, stage, by, started, updated, halt)
           values (?, 'i1', 'sara', 1, ?, 'x', 1, 1, ?)`,
          [id, stage, halt],
        );
      const halt = (state: string, at: number) => JSON.stringify({ state, why: 'w', at });
      insert('stopped-here', 'stopped', halt('requesting', 1_796_657_475_571));
      insert('failed-seconds', 'failed', halt('halted', 1_796_657_425.898));
      insert('stopped-seconds', 'stopped', halt('confirming', 1_796_657_430));
      insert('stopping', 'stopping', halt('requesting', 1_796_657_475_571));
      insert('no-halt', 'stopped', null);
      old.$client.close();
      const db = openDb(path, 2);
      const halts = Object.fromEntries(
        db
          .select()
          .from(runs)
          .all()
          .map((r) => [r.id, [r.stage, r.halt]]),
      );
      expect(halts).toEqual({
        'stopped-here': ['stopped', { state: 'halted', why: 'w', at: 1_796_657_475_571 }],
        'failed-seconds': ['failed', { state: 'halted', why: 'w', at: 1_796_657_425_898 }],
        'stopped-seconds': ['stopped', { state: 'halted', why: 'w', at: 1_796_657_430_000 }],
        stopping: ['stopping', { state: 'requesting', why: 'w', at: 1_796_657_475_571 }],
        'no-halt': ['stopped', null],
      });
      db.$client.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a run saved stopped before stopping is stopping while its chats were not seen settled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docket-db-'));
    const before = join(dir, 'before');
    const all = readdirSync(MIGRATIONS).sort();
    for (const m of all.slice(0, all.indexOf('20261205002412_run_stopping'))) {
      cpSync(join(MIGRATIONS, m), join(before, m), { recursive: true });
    }
    const path = join(dir, 'docket.db');
    const old = openDb(path, 1, before);
    // in the columns runs had then: today's schema has more
    const insert = (id: string, halt: string | null) =>
      old.$client.run(
        `insert into runs (id, issue, agent, attempt, stage, by, started, updated, halt)
         values (?, 'i1', 'sara', 1, 'stopped', 'x', 1, 1, ?)`,
        [id, halt],
      );
    for (const state of ['requesting', 'confirming', 'stuck', 'halted'] as const) {
      insert(state, JSON.stringify({ state, why: '', at: 1 }));
    }
    insert('before-halts', null);
    old.$client.close();
    const db = openDb(path, 2);
    const stages = Object.fromEntries(
      db
        .select()
        .from(runs)
        .all()
        .map((r) => [r.id, r.stage]),
    );
    expect(stages).toEqual({
      requesting: 'stopping',
      confirming: 'stopping',
      stuck: 'stopping',
      halted: 'stopped',
      'before-halts': 'stopped',
    });
    db.$client.close();
  });
});
