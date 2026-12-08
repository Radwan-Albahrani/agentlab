// What the hub keeps on disk (hub/tests/test_hub.py Files) and its first start over the Python hub's data: secrets stay
// private and keep their file, every data file keeps the Python hub's bytes, and config.db is brought to the drizzle
// schema once, with a copy of the Python file kept. Fixtures: test/fixtures/python (made by the Python hub's code).
import { beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createPublicKey } from 'node:crypto';
import { dirname, join } from 'node:path';
import { saveDisplay } from '#hub/src/display.ts';
import { rowsOf } from '#hub/src/db/testing.ts';
import { ping } from '#hub/src/notify/bark.ts';
import { b64 } from '#hub/src/notify/webpush.ts';
import { CONFIG_STEP, migrate, migrationsFile } from '#hub/src/migrate.ts';
import { testHub, type TestHub } from '../../support/harness.ts';

const PYTHON = join(import.meta.dir, '..', '..', 'support', 'fixtures', 'python');
const PERSON = 'admin@example.com';

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

// A data file as the Python hub wrote it (kept as <name>.txt, so the formatter leaves its bytes alone).
const fixture = (rel: string): string => readFileSync(join(PYTHON, `${rel}.txt`), 'utf8');
const stored = (rel: string): string => readFileSync(join(t.env.data, rel), 'utf8');

function copyFixture(rel: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, fixture(rel));
}

const DATA = [
  `notify/${PERSON}.json`,
  `notify/${PERSON}.log.json`,
  `push/${PERSON}.json`,
  `inbox/${PERSON}.json`,
  'display.json',
];

// The Python hub's data and its companion's config.db, as they are on disk before the first TypeScript start.
function pythonData(): string {
  for (const rel of DATA) copyFixture(`data/${rel}`, join(t.env.data, rel));
  const db = join(t.env.companions, 'scout', 'config.db');
  mkdirSync(join(t.env.companions, 'scout'), { recursive: true });
  cpSync(join(PYTHON, 'companions', 'scout', 'config.db'), db);
  return db;
}

describe('files', () => {
  test('a new companion secret is private and an existing one keeps its file', () => {
    const name = 'companions/scout/user-token.txt';
    const path = join(t.env.secrets, name);
    t.hub.secrets.save(name, 'xoxp-1', true);
    const first = statSync(path);
    expect(first.mode & 0o777).toBe(0o600);
    if (process.getuid?.() === 0) expect(first.uid).toBe(1000); // the companion's user reads it
    chmodSync(path, 0o640);
    t.hub.secrets.save(name, 'xoxp-2');
    const again = statSync(path);
    expect([again.ino, again.mode & 0o777]).toEqual([first.ino, 0o640]);
    expect(t.hub.secrets.value(name)).toBe('xoxp-2');
    expect(statSync(join(t.env.secrets, '.versions')).mode & 0o077).toBe(0);
  });

  test("settings, display and the push log are written in the Python hub's bytes", async () => {
    const settings = JSON.parse(fixture(`data/notify/${PERSON}.json`)) as Parameters<typeof t.hub.phones.save>[1];
    t.hub.phones.save(PERSON, settings);
    expect(stored(`notify/${PERSON}.json`)).toBe(fixture(`data/notify/${PERSON}.json`));
    saveDisplay(t.hub.displayFile, { presenting: true, items: { 'page.secrets': 'hide' } });
    expect(stored('display.json')).toBe(fixture('data/display.json'));

    const log = `data/notify/${PERSON}.log.json`;
    copyFixture(log, join(t.env.data, 'notify', `${PERSON}.log.json`));
    await t.hub.bark.send(ping({ person: PERSON, title: 'Agents · lab', body: 'Done.' }));
    const written = stored(`notify/${PERSON}.log.json`);
    expect(written).toStartWith('[{"at": ');
    expect(written).toContain('"title": "Agents \\u00b7 lab"');
    expect(written).toEndWith(`, ${fixture(log).slice(1)}`); // the Python entry, byte for byte
    expect(readdirSync(join(t.env.data, 'notify')).filter((n) => n.endsWith('.tmp'))).toEqual([]);

    const subs = `data/push/${PERSON}.json`;
    copyFixture(subs, join(t.env.data, 'push', `${PERSON}.json`));
    t.hub.webpush.subscribe(PERSON, { endpoint: 'https://push.example.com/b', keys: { p256dh: 'p', auth: 'a' } });
    expect(stored(`push/${PERSON}.json`)).toStartWith(`${fixture(subs).slice(0, -2)},\n {\n  "endpoint": `);
  });
});

describe('first start over the Python hub', () => {
  test("the Python hub's files read as they are, and stay as they are", () => {
    pythonData();
    const pem = join(t.env.data, 'push', 'vapid.pem');
    // the Python hub's key: PKCS8 PEM, as cryptography writes it
    const made = Bun.spawnSync(['openssl', 'genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256']);
    writeFileSync(pem, made.stdout, { mode: 0o600 });
    const before = readFileSync(pem, 'utf8');
    const point = createPublicKey(before).export({ format: 'jwk' });
    const raw = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(point.x ?? '', 'base64url'),
      Buffer.from(point.y ?? '', 'base64url'),
    ]);
    expect(t.hub.webpush.publicKey()).toBe(b64(raw)); // browsers' subscriptions stay bound to it

    expect(t.hub.webpush.subscriptions(PERSON).map((s) => s.endpoint)).toEqual(['https://web.push.apple.com/QExample']);
    expect(t.hub.phones.load(PERSON)).toMatchObject({ device_key: 'ExampleDeviceKey', encrypt: true, min_minutes: 5 });
    expect(t.hub.bark.history(PERSON).map((s) => s.title)).toEqual(['Agents · admin']);
    expect(t.hub.inbox.snoozed(PERSON)).toEqual({ 'scout/t2': 4102444800 });

    expect(migrate(t.env)).toEqual([CONFIG_STEP]);
    for (const rel of DATA) expect([rel, stored(rel)]).toEqual([rel, fixture(`data/${rel}`)]);
    expect([readFileSync(pem, 'utf8'), statSync(pem).mode & 0o777]).toEqual([before, 0o600]);
  });

  test("config.db gets drizzle's journal once, its settings kept and the Python file copied first", () => {
    const db = pythonData();
    chmodSync(db, 0o640);
    const inode = statSync(db).ino;
    expect(migrate(t.env)).toEqual([CONFIG_STEP]);

    const copy = join(t.env.companions, 'scout', '.pre-ts-hub', '0000_baseline', 'config.db');
    expect(rowsOf(copy, 'select app, home, paused from channel_settings order by app')).toEqual(
      rowsOf(
        join(PYTHON, 'companions', 'scout', 'config.db'),
        'select app, home, paused from channel_settings order by app',
      ),
    );
    expect(rowsOf(copy, "select name from sqlite_master where name = '__drizzle_migrations'")).toEqual([]);
    expect(rowsOf(db, 'select count(*) from __drizzle_migrations')).toEqual([[1]]);
    expect([statSync(db).ino, statSync(db).mode & 0o777]).toEqual([inode, 0o640]); // the companion reads this file

    const config = t.hub.companions.config('scout');
    const legacy: unknown[][] = config.legacySettings()?.map((r) => [r.app, r.home, r.paused]) ?? [];
    expect(legacy).toEqual(rowsOf(db, 'select app, home, paused from channel_settings order by app')); // the service takes these over
    const routing = config.routing(['slack', 'telegram']);
    expect(routing.rules.map((r) => [r.id, r.note, r.action])).toEqual([
      ['a1b2c3d4', 'team posts', { do: 'post', channel: 'C0TEAM' }],
    ]);
    expect(routing.notices.approval).toBe('home');
    expect(config.instructions(['slack', 'telegram'])['companion']).toBe('Answer in English.');
    expect(config.features()).toEqual({ slack: { errands: true } });

    const record = readFileSync(migrationsFile(t.env), 'utf8');
    expect(migrate(t.env)).toEqual([]); // a second start does nothing
    expect(readFileSync(migrationsFile(t.env), 'utf8')).toBe(record);
    expect(rowsOf(db, 'select count(*) from __drizzle_migrations')).toEqual([[1]]);
  });

  test('a hub with no data yet records the step and makes nothing else', () => {
    expect(migrate(t.env)).toEqual([CONFIG_STEP]);
    expect(existsSync(join(t.env.companions, 'scout', 'config.db'))).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(migrationsFile(t.env), 'utf8')) as object)).toEqual([CONFIG_STEP]);
  });
});
