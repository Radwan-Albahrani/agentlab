// companion.db, settings.json and config.db as the companion writes and reads them.
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_SQL } from '../../../../packages/platform/src/companion/migrations.ts';
import { dumps, normalise } from '../../../../packages/platform/src/companion/settings-rule.ts';
import { CompanionStore, noConfig } from '../../../../packages/platform/src/companion/store.ts';
import type { DecisionRow, Field, ItemRow, PullRow } from '../../../../packages/platform/src/companion/tables.ts';

interface Table {
  fields: Field[];
  rows: { key: string; value: unknown; bot: unknown }[];
  file: { values: Record<string, unknown>; text: string };
}

const TABLE = JSON.parse(readFileSync(join(import.meta.dir, '../fixtures/settings_table.json'), 'utf8')) as Table;

function folder(): string {
  return mkdtempSync(join(tmpdir(), 'companion-store-'));
}

function open(dir = folder(), schema: Field[] = TABLE.fields): CompanionStore {
  return new CompanionStore({ name: 't', agent: 'agent', dir, schema });
}

function one(dir: string, sql: string): Record<string, unknown> {
  const db = new Database(join(dir, 'companion.db'), { readonly: true });
  try {
    return db.query(sql).get() as Record<string, unknown>;
  } finally {
    db.close();
  }
}

function item(text: string, id = 'store-1'): ItemRow {
  return { id, task: 'C1:9.1', seq: 1, kind: 'message', state: 'sent', at: 1, data: { text } };
}

describe('settings', () => {
  test.each(TABLE.rows.map((r) => [`${r.key}=${JSON.stringify(r.value)}`, r] as const))(
    'a setting reads with its refused entries left out: %s',
    (_name, row) => {
      const dir = folder();
      const comp = open(dir);
      writeFileSync(join(dir, 'settings.json'), JSON.stringify({ [row.key]: row.value }));
      expect(comp.setting(row.key)).toEqual(row.bot);
      comp.close();
    },
  );

  test('a setting it writes has the bytes the hub and the host write', () => {
    const dir = folder();
    const comp = open(dir);
    comp.setSettings(TABLE.file.values);
    expect(readFileSync(join(dir, 'settings.json'), 'utf8')).toBe(TABLE.file.text);
    comp.setSettings({ org: 'Café Ölmüller' });
    expect(readFileSync(join(dir, 'settings.json'), 'utf8')).toContain('"org": "Caf\\u00e9 \\u00d6lm\\u00fcller"');
    comp.close();
  });

  test('a change on the page is picked up without a restart, and refusals say why', () => {
    const dir = folder();
    const comp = open(dir);
    expect(comp.setting('mode')).toBe('tag');
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ mode: 'team' }));
    expect(comp.setting('mode')).toBe('team');
    const people = TABLE.fields.find((f) => f.key === 'access');
    if (!people) throw new Error('no people field');
    expect(normalise(people, ['U1', 'bad id'], 'Telegram')[1]).toEqual(["Not a Telegram person: 'bad id'"]);
    expect(dumps({ a: [] })).toBe('{\n "a": []\n}\n');
    comp.close();
  });
});

describe('companion.db', () => {
  test('events are appended', () => {
    const dir = folder();
    const comp = open(dir);
    comp.event('sent', 'Message to Alex', { to: 'Alex', detail: 'Here you go' });
    comp.event('failed', 'x'.repeat(300), { ok: false });
    expect(one(dir, 'select count(*) n from events').n).toBe(2);
    expect(one(dir, 'select length(title) t, ok from events where id = 2')).toEqual({
      t: 200,
      ok: 0,
    });
    comp.close();
  });

  test('unchanged rows are not rewritten, a changed one is', async () => {
    const dir = folder();
    const comp = open(dir);
    comp.items([item('hi')]);
    const before = Number(one(dir, "select updated u from items where id = 'store-1'").u);
    await Bun.sleep(10);
    comp.items([item('hi')]);
    expect(one(dir, "select updated u from items where id = 'store-1'").u).toBe(before);
    comp.items([item('hello')]);
    expect(one(dir, "select updated u from items where id = 'store-1'").u).toBeGreaterThan(before);
    comp.close();
  });

  test('a nested change in place is published', () => {
    const dir = folder();
    const comp = open(dir);
    const it = item('hi');
    comp.items([it]);
    it.data['text'] = 'edited';
    comp.items([it]);
    expect(JSON.parse(String(one(dir, "select data d from items where id = 'store-1'").d))).toEqual({
      text: 'edited',
    });
    const pull = { id: 'o/r#1', repo: 'o/r', number: 1, updated: 'u', review: { counts: { findings: 1 } } };
    comp.pulls([pull as unknown as PullRow]);
    pull.review.counts.findings = 3;
    comp.pulls([pull as unknown as PullRow]);
    const data = JSON.parse(String(one(dir, "select data d from pulls where id = 'o/r#1'").d)) as typeof pull;
    expect(data.review.counts.findings).toBe(3);
    const decision = { id: 'x|1', kind: 'approval', state: 'waiting', at: 1, title: 'Merge?' };
    comp.decisions([decision as DecisionRow]);
    decision.state = 'deciding';
    comp.decisions([decision as DecisionRow]);
    expect(one(dir, "select state s from decisions where id = 'x|1'").s).toBe('deciding');
    comp.close();
  });

  test("a case's whole conversation removes its rows that are gone", () => {
    const dir = folder();
    const comp = open(dir);
    const line = (ts: string) => ({
      id: `k|${ts}`,
      task: 'k',
      at: Number(ts),
      data: {
        ts,
        who: 'Alex',
        kind: 'person' as const,
        avatar: '',
        app: 'slack',
        where: '#x',
        text: 'hi',
        files: [],
        state: 'said' as const,
        link: '',
        side: 'thread' as const,
        markup: 'markdown' as const,
      },
    });
    comp.lines([line('1'), line('2')]);
    comp.lines([line('1')], 'k');
    expect(one(dir, 'select count(*) n from thread').n).toBe(1);
    comp.close();
  });

  test('the store keeps any JSON per key and deletes keys', () => {
    const comp = open();
    comp.storePut({ 'task:C1:1.1': { title: 'x', items: [] }, 'tg:meta': { offset: 7 } });
    comp.storeDelete(['task:C1:1.1']);
    expect(comp.storeAll()).toEqual({ 'tg:meta': { offset: 7 } });
    expect(comp.done('x')).toBe(false);
    comp.markDone('x');
    expect(comp.done('x')).toBe(true);
    comp.close();
  });

  test('an older database gains the new tables and columns and keeps its rows, after a backup', () => {
    const dir = folder();
    const old = new Database(join(dir, 'companion.db'), { create: true });
    old.run('create table tasks (id text primary key, title text)');
    old.run("insert into tasks values ('t1', 'Old')");
    old.run('create table channels (app text, state text, detail text, link text, since float, updated float)');
    old.run("insert into channels values ('slack', 'live', '', '', 1.0, 1.0)");
    old.close();
    const comp = open(dir);
    expect(one(dir, "select title from tasks where id = 't1'").title).toBe('Old');
    expect(one(dir, "select features from channels where app = 'slack'").features).toBeNull();
    comp.channels([{ app: 'slack', state: 'live', detail: '', since: 1, link: 'https://example', features: [] }]);
    expect(one(dir, 'select link from channels').link).toBe('https://example');
    expect(existsSync(join(dir, '.pre-ts', '0000_baseline', 'companion.db'))).toBe(true);
    comp.close();
    open(dir).close(); // a second start: nothing to migrate, nothing to back up again
  });

  test('heartbeat and the WhatsApp link file', () => {
    const dir = folder();
    const comp = open(dir);
    comp.heartbeat({ mode: 'tag', connected: true });
    const beat = JSON.parse(readFileSync(join(dir, 'heartbeat.json'), 'utf8')) as Record<string, unknown>;
    expect(beat).toMatchObject({ name: 't', agent: 'agent', mode: 'tag', connected: true });
    comp.whatsappLink({ state: 'code', code: 'ABCD-1234', expires: 9 });
    const path = join(dir, 'whatsapp-link.json');
    expect(Bun.file(path).size).toBeGreaterThan(0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    comp.whatsappLink(null);
    expect(existsSync(path)).toBe(false);
    comp.close();
  });
});

describe("the hub's config.db", () => {
  test('reads as defaults until the hub writes it, then as written, an older hub one table short at a time', () => {
    const dir = folder();
    const comp = open(dir);
    const fresh = (): ReturnType<CompanionStore['config']> => {
      (comp as unknown as { configRead: [number, unknown] }).configRead = [0, noConfig()];
      return comp.config();
    };
    expect(fresh()).toEqual(noConfig());
    const db = new Database(join(dir, 'config.db'), { create: true });
    db.run('create table unrelated (x)');
    expect(fresh()).toEqual(noConfig());
    for (const stmt of CONFIG_SQL.split('--> statement-breakpoint')) db.run(stmt);
    db.run("insert into channel_settings values ('telegram', 1, 0, 1.0, 'owner@example.com')");
    db.run("insert into channel_settings values ('slack', 0, 1, 1.0, 'owner@example.com')");
    db.run("insert into notice_prefs values ('approval', 'telegram', 1.0, '')");
    const rule = { id: 'a1', position: 0, enabled: true, match: {}, action: { do: 'approval' }, note: '' };
    db.run("insert into routing_rules values ('a1', 0, 1, '{}', '{\"do\": \"approval\"}', '', 1.0, '')");
    db.run("insert into instructions values ('companion', 'Be brief.', 1.0, '')");
    db.run("insert into channel_features values ('telegram', 'topics', 'false', 1.0, '')");
    const full = {
      home: 'telegram',
      paused: ['slack'],
      notices: { approval: 'telegram' },
      rules: [rule],
      instructions: { companion: 'Be brief.' },
      features: { telegram: { topics: false } },
    };
    expect(fresh()).toEqual(full);
    for (const [table, gone] of [
      ['channel_features', { features: {} }],
      ['instructions', { instructions: {} }],
      ['routing_rules', { rules: [] }],
      ['notice_prefs', { notices: {} }],
      ['channel_settings', { home: '', paused: [] }],
    ] as const) {
      db.run(`drop table ${table}`);
      Object.assign(full, gone);
      expect(fresh()).toEqual(full);
    }
    db.close();
    expect(existsSync(join(dir, 'config.db-wal'))).toBe(false);
    comp.close();
  });
});
