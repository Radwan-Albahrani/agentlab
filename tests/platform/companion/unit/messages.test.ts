// 0012_messages: the messages table appears with what the older events already hold (sent and files events, a vacation
// reply, the team watch's reminders, the digests), a copy of the database is kept first, and a second start changes
// nothing. CompanionStore.sent writes a message and its line in the activity feed.
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { COLUMNS_STEP, POLLS_PULLS_STEP } from '#packages/platform/src/companion/columns.ts';
import { FOLD_STEP } from '#packages/platform/src/companion/fold.ts';
import { COMPANION_MIGRATIONS } from '#packages/platform/src/companion/migrations.ts';
import { CompanionStore, openCompanionDb } from '#packages/platform/src/companion/store.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-messages-'));
  dirs.push(dir);
  return dir;
};

const read = (path: string, sql: string): Record<string, unknown>[] => {
  const client = new Database(path, { readonly: true });
  try {
    return client.query(sql).all() as Record<string, unknown>[];
  } finally {
    client.close();
  }
};

const MESSAGES = 'select at_ms, source, task, "to", title, text, ok from messages order by at_ms, id';

// a companion.db as 0011 left it, holding these events: [at_ms, kind, title, task, to, detail, ok]
function before(path: string, events: [number, string, string, string | null, string | null, string, number][]): void {
  const client = new Database(path, { create: true });
  client.run('pragma foreign_keys = on');
  migrate(
    drizzle({ client }),
    COMPANION_MIGRATIONS.slice(
      0,
      COMPANION_MIGRATIONS.findIndex((m) => m.name === '0012_messages'),
    ),
  );
  const meta = client.query('insert into meta (key, value, at_ms) values (?, ?, ?)');
  for (const step of [FOLD_STEP, COLUMNS_STEP, POLLS_PULLS_STEP]) meta.run(step, '{}', 1000);
  const add = client.query(
    'insert into events (at_ms, kind, title, task, "to", detail, ok) values (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const e of events) add.run(...e);
  client.close();
}

test('the older sent events, replies, reminders and digests become messages once, and nothing else does', () => {
  const dir = folder();
  const path = join(dir, 'companion.db');
  before(path, [
    [1000, 'sent', 'Message to Sara', 't1', 'Sara', 'Here is the summary', 1],
    [2000, 'sent', 'Message to Alex', 't2', 'Alex', 'framed reply', 1], // the vacation reply's own sent event...
    [2010, 'vacation_sent', 'Replied to Alex', 't2', 'Alex', 'Back on Monday', 1], // ...and its vacation event
    [2500, 'vacation_sent', 'Replied to Bo', 't3', 'Bo', 'A reply with no sent event', 1],
    [3000, 'sent', 'Message sent to Ali by DM', 't4', 'Ali by DM', 'Hi Ali', 1],
    [3100, 'sent', 'Product update posted to #news', null, '#news', 'revision 2', 1],
    [3200, 'sent', 'Review of example/app#1: clean', 't5', 'example/app#1', '', 1],
    [3300, 'sent', 'Review result for app#1', null, 'Omar', 'Slack refused the DM', 0],
    [3400, 'sent', 'Test message on Slack', null, 'you', '', 1],
    [3500, 'sent', 'Slack login to Eli (private DM)', 't6', 'Eli', 'username eli; password not logged', 1],
    [4000, 'files', 'Shared the report', 't7', 'Sara', 'report.pdf', 1],
    [5000, 'vacation_team_nudged', 'Reminded Ali', 't8', 'Ali', JSON.stringify({ text: 'PR waits', keys: ['a'] }), 1],
    [6000, 'vacation_digest', 'While you were away', null, null, 'Sam merged #12', 1],
    [7000, 'received', 'Sara wrote', 't1', null, 'not a sent message', 1],
    [7100, 'vacation_team_note', 'A note from you', null, null, '{}', 1],
  ]);

  openCompanionDb(path).client.close();
  const rows = read(path, MESSAGES);
  expect(rows.map((r) => [r['at_ms'], r['source'], r['to'], r['text']])).toEqual([
    [1000, 'message', 'Sara', 'Here is the summary'],
    [2000, 'vacation', 'Alex', 'framed reply'], // once: its vacation_sent event is not a second message
    [2500, 'vacation', 'Bo', 'A reply with no sent event'],
    [3000, 'post', 'Ali by DM', 'Hi Ali'],
    [3100, 'post', '#news', 'revision 2'],
    [3200, 'review', 'example/app#1', ''],
    [3300, 'review', 'Omar', 'Slack refused the DM'],
    [3400, 'notice', 'you', ''],
    [3500, 'login', 'Eli', 'username eli; password not logged'],
    [4000, 'message', 'Sara', 'report.pdf'],
    [5000, 'reminder', 'Ali', 'PR waits'],
    [6000, 'digest', 'you', 'Sam merged #12'],
  ]);
  expect(rows.find((r) => r['at_ms'] === 3300)?.['ok']).toBe(0);
  expect(rows.find((r) => r['at_ms'] === 5000)).toMatchObject({ task: 't8', title: 'Reminded Ali' });
  expect(read(path, 'select count(*) as n from events')).toEqual([{ n: 15 }]); // the events stay as they were
  expect(existsSync(join(dir, '.pre-ts', '0012_messages', 'companion.db'))).toBe(true);

  openCompanionDb(path).client.close(); // a second start: no second backfill
  expect(read(path, MESSAGES)).toEqual(rows);
  expect(read(path, 'select count(*) as n from __drizzle_migrations')).toEqual([{ n: COMPANION_MIGRATIONS.length }]);
});

test('a new database gets the table empty', () => {
  const dir = folder();
  openCompanionDb(join(dir, 'companion.db')).client.close();
  expect(read(join(dir, 'companion.db'), 'select count(*) as n from messages')).toEqual([{ n: 0 }]);
});

test('sent writes the message with its files and link, and its line in the activity feed', () => {
  const dir = folder();
  const store = new CompanionStore({ name: 't', agent: 'agent', dir, schema: [] });
  store.sent({
    source: 'reminder',
    task: 'k1',
    to: 'Ali',
    title: 'Reminded Ali',
    text: 'PR waits',
    files: ['a.pdf'],
    link: 'https://example.com/p1',
  });
  store.sent({ source: 'post', to: '#news', title: 'Posted', ok: false });
  store.close();
  const path = join(dir, 'companion.db');
  expect(read(path, 'select source, task, "to", title, text, files, link, ok from messages order by id')).toEqual([
    {
      source: 'reminder',
      task: 'k1',
      to: 'Ali',
      title: 'Reminded Ali',
      text: 'PR waits',
      files: '["a.pdf"]',
      link: 'https://example.com/p1',
      ok: 1,
    },
    { source: 'post', task: null, to: '#news', title: 'Posted', text: '', files: '[]', link: '', ok: 0 },
  ]);
  expect(read(path, 'select title, task, "to", detail, ok from events where kind = \'sent\' order by id')).toEqual([
    { title: 'Reminded Ali', task: 'k1', to: 'Ali', detail: 'PR waits', ok: 1 },
    { title: 'Posted', task: null, to: '#news', detail: '', ok: 0 },
  ]);
});
