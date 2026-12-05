// Rows a channel takes over from the companion that ran its app before: they replace its store, once, and start it afresh.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Channel, Policy } from '@agentlab/contracts/channels';
import { logger } from '@agentlab/log';
import { eq } from 'drizzle-orm';
import { carried, carryFile } from '../src/carry.ts';
import { channels, openDb, owners, policies, store, threads } from '../src/db/index.ts';
import { Lifecycle } from '../src/machine.ts';

const log = logger('carry-test', () => {});
const POLICY: Policy = { access: [], dryRun: false, features: {} };
const dirs: string[] = [];
const channel: Channel = { id: 'leafy-whatsapp', app: 'whatsapp', owner: 'sara', label: 'WhatsApp', attach: [] };

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folder(): string {
  const d = mkdtempSync(join(tmpdir(), 'carry-'));
  dirs.push(d);
  mkdirSync(join(d, 'carry'));
  return d;
}

test("the carried rows replace the channel's store (a rolled-back attempt's rows are older), then the file is gone", () => {
  const data = folder();
  const db = openDb('');
  db.insert(store)
    .values({ channel: channel.id, key: 'wa:sent', value: ['from a rolled-back attempt'] })
    .run();
  db.insert(store).values({ channel: channel.id, key: 'wa:stale', value: 1 }).run();
  db.insert(store)
    .values({ channel: 'other-whatsapp', key: 'wa:sent', value: ['theirs'] })
    .run();
  writeFileSync(
    carryFile(data, channel.id),
    JSON.stringify({
      channel: channel.id,
      store: { 'wa:meta': { owner: '1@s.whatsapp.net' }, 'wa:sent': ['new'], 'wa:device': 'leafy' },
    }),
  );
  carried(db, data, log)(channel);
  const rows = (id: string): Record<string, unknown> =>
    Object.fromEntries(
      db
        .select()
        .from(store)
        .all()
        .filter((r) => r.channel === id)
        .map((r) => [r.key, r.value]),
    );
  expect(rows(channel.id)).toEqual({
    'wa:meta': { owner: '1@s.whatsapp.net' },
    'wa:sent': ['new'],
    'wa:device': 'leafy',
  });
  expect(rows('other-whatsapp')).toEqual({ 'wa:sent': ['theirs'] });
  expect(existsSync(carryFile(data, channel.id))).toBe(false);
  db.insert(store)
    .values({ channel: channel.id, key: 'wa:log:1', value: [1] })
    .run();
  carried(db, data, log)(channel); // nothing left to take: the channel's own rows since stay
  expect(rows(channel.id)['wa:log:1']).toEqual([1]);
});

test('a channel a rolled-back attempt left offline, near its retry cap, starts afresh from an empty carry', () => {
  const data = folder();
  const db = openDb('');
  const slack: Channel = { ...channel, id: 'leafy-slack', app: 'slack' };
  // what the live attempt left: offline after 7 retries, its owner, a thread, a policy
  let snapshot: unknown = null;
  const stale = new Lifecycle(undefined, (persisted) => {
    snapshot = persisted;
  });
  stale.send({ type: 'SECRETS_SET' });
  stale.send({ type: 'DROPPED' });
  for (let n = 0; n < 7; n++) {
    stale.send({ type: 'RETRY' });
    stale.send({ type: 'DROPPED' });
  }
  expect(snapshot).toMatchObject({ value: 'offline', context: { retries: 7 } });
  db.insert(channels).values({ id: slack.id, config: slack, snapshot, updated: 1 }).run();
  db.insert(owners).values({ channel: slack.id, owner: 'U_OLD' }).run();
  db.insert(threads).values({ channel: slack.id, conversation: 'D1', thread: '1.0', companion: 'leafy', at: 1 }).run();
  db.insert(policies).values({ channel: slack.id, companion: 'leafy', policy: POLICY, at: 1 }).run();
  writeFileSync(carryFile(data, slack.id), JSON.stringify({ channel: slack.id, store: {} }));
  carried(db, data, log)(slack);
  const row = db.select().from(channels).where(eq(channels.id, slack.id)).get();
  expect(row?.snapshot ?? null).toBeNull();
  expect(new Lifecycle(row?.snapshot, () => undefined).state).toBe('unconfigured');
  expect(db.select().from(owners).all()).toEqual([]);
  expect(db.select().from(threads).all()).toEqual([]);
  expect(db.select().from(policies).all()).toHaveLength(1); // the companion's own decision stays
});

test("another channel's file, or one that doesn't parse, is left for a person to see", () => {
  const data = folder();
  const db = openDb('');
  writeFileSync(carryFile(data, channel.id), JSON.stringify({ channel: 'other-whatsapp', store: { 'wa:x': 1 } }));
  carried(db, data, log)(channel);
  expect(existsSync(carryFile(data, channel.id))).toBe(true);
  expect(db.select().from(store).all()).toEqual([]);
});
