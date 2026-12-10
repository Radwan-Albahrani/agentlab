// The companion's settings in companion.db: each read through the settings rule, settings.json written as their copy
// with the bytes the hub and the host write, and a file someone else wrote taken in as a change of its own.
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { openCompanionDb, type Field } from '@agentlab/platform/companion';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FROM_FILE,
  CompanionsSettingsRepository,
  CompanionsSettingsService,
} from '#backend/src/features/companions/index.ts';
import { Database } from '#backend/src/core/database.ts';
import { REPO } from '#tests/support/repo.ts';

interface Table {
  fields: Field[];
  rows: { key: string; value: unknown; bot: unknown }[];
  file: { values: Record<string, unknown>; text: string };
}

const TABLE = JSON.parse(
  readFileSync(join(REPO, 'tests', 'platform', 'companion', 'fixtures', 'settings_table.json'), 'utf8'),
) as Table;

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).toReversed()) await close();
});
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'companion-settings-'));
  dirs.push(dir);
  return dir;
}

interface Opened {
  value: (key: string) => unknown;
  set: (values: Record<string, unknown>, by?: string) => void;
  rows: () => { key: string; value: string; version: number; by: string }[];
}

// The service over a companion.db in `dir`, as the companion starts it.
function start(dir: string): Opened {
  const { db, client } = openCompanionDb(join(dir, 'companion.db'));
  const layer = CompanionsSettingsService.layer({ dir, schema: TABLE.fields }).pipe(
    Layer.provide(CompanionsSettingsRepository.layer),
    Layer.provide(Database.layer(Object.assign(db, { $client: client }))),
  );
  const runtime = ManagedRuntime.make(layer);
  closers.push(
    async () => {
      await runtime.dispose();
    },
    () => {
      client.close();
    },
  );
  const run = <A, E>(use: (s: CompanionsSettingsService['Service']) => Effect.Effect<A, E>): A =>
    runtime.runSync(Effect.flatMap(Effect.service(CompanionsSettingsService), use));
  return {
    value: (key) => run((s) => s.value(key)),
    set: (values, by = 'companion') => {
      run((s) => s.set(values, by));
    },
    rows: () =>
      client.query('select key, value, version, by from settings order by key').all() as ReturnType<Opened['rows']>,
  };
}

// settings.json as the hub writes it, its mtime moved so it reads as new.
function hubWrites(dir: string, values: Record<string, unknown>, bump = 1000): void {
  const path = join(dir, 'settings.json');
  writeFileSync(path, JSON.stringify(values));
  const at = Date.now() / 1000 + bump;
  utimesSync(path, at, at);
}

describe('settings', () => {
  test.each(TABLE.rows.map((r) => [`${r.key}=${JSON.stringify(r.value)}`, r] as const))(
    'a setting reads with its refused entries left out: %s',
    (_name, row) => {
      const dir = folder();
      const s = start(dir);
      hubWrites(dir, { [row.key]: row.value });
      expect(s.value(row.key)).toEqual(row.bot);
    },
  );

  test('a change it makes is one version in the table and settings.json has the bytes the hub and the host write', () => {
    const dir = folder();
    const s = start(dir);
    expect(s.value('mode')).toBe('tag');
    expect(readFileSync(join(dir, 'settings.json'), 'utf8')).toBe('{}\n'); // a first start writes the copy
    s.set(TABLE.file.values);
    expect(readFileSync(join(dir, 'settings.json'), 'utf8')).toBe(TABLE.file.text);
    expect(new Set(s.rows().map((r) => [r.version, r.by].join(',')))).toEqual(new Set(['1,companion']));
    s.set({ org: 'Café Ölmüller' }, 'owner');
    expect(readFileSync(join(dir, 'settings.json'), 'utf8')).toContain('"org": "Caf\\u00e9 \\u00d6lm\\u00fcller"');
    expect(s.rows().find((r) => r.key === 'org')).toMatchObject({ version: 2, by: 'owner' });
  });

  test("the page's change is taken in without a restart, a key it drops goes, and an unknown key is refused", () => {
    const dir = folder();
    const s = start(dir);
    expect(s.value('mode')).toBe('tag');
    hubWrites(dir, { mode: 'team', org: 'Acme' });
    expect(s.value('mode')).toBe('team');
    expect(s.rows().map((r) => [r.key, r.by])).toEqual([
      ['mode', FROM_FILE],
      ['org', FROM_FILE],
    ]);
    hubWrites(dir, { org: 'Acme' }, 2000);
    expect(s.value('mode')).toBe('tag');
    expect(s.rows().map((r) => r.key)).toEqual(['org']);
    expect(() => s.value('nope')).toThrow('nope');
  });

  test('a switch turned off and on again (the Reviews one) is read on the very next call, with no restart', () => {
    const dir = folder();
    const s = start(dir);
    expect(s.value('auto_retry')).toBe(true);
    hubWrites(dir, { auto_retry: false });
    expect(s.value('auto_retry')).toBe(false);
    hubWrites(dir, { auto_retry: true }, 1001);
    expect(s.value('auto_retry')).toBe(true);
    hubWrites(dir, { auto_retry: false }, 1002);
    hubWrites(dir, { auto_retry: true }, 1003); // two writes between two reads: the last one wins
    expect(s.value('auto_retry')).toBe(true);
  });

  test('a half-written file is read again later, and a restart keeps what the table holds', async () => {
    const dir = folder();
    const s = start(dir);
    s.set({ mode: 'team' });
    const path = join(dir, 'settings.json');
    writeFileSync(path, '{"mode": ');
    expect(s.value('mode')).toBe('team');
    hubWrites(dir, { mode: 'tag' });
    expect(s.value('mode')).toBe('tag');
    for (const close of closers.splice(0).toReversed()) await close();
    rmSync(path);
    const again = start(dir);
    expect(again.value('mode')).toBe('tag');
    expect(readFileSync(path, 'utf8')).toBe('{\n "mode": "tag"\n}\n'); // the copy is written again
  });
});
