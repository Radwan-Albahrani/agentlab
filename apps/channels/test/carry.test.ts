// Rows a channel takes over from the companion that ran its app before: they replace its store, once.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Channel } from '@agentlab/contracts/channels';
import { logger } from '@agentlab/log';
import { carried, carryFile } from '../src/carry.ts';
import { openDb, store } from '../src/db/index.ts';

const log = logger('carry-test', () => {});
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

test("another channel's file, or one that doesn't parse, is left for a person to see", () => {
  const data = folder();
  const db = openDb('');
  writeFileSync(carryFile(data, channel.id), JSON.stringify({ channel: 'other-whatsapp', store: { 'wa:x': 1 } }));
  carried(db, data, log)(channel);
  expect(existsSync(carryFile(data, channel.id))).toBe(true);
  expect(db.select().from(store).all()).toEqual([]);
});
