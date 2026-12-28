// What `cloudflare setup` says: one line per change of the account, "no changes" on a rerun, and the same lines with
// nothing written on a dry run.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync } from 'node:fs';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import type { CloudflareApi } from '#agentctl/src/features/network/utils/cloud.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { FakeCloudflare } from '#tests/agentctl/support/fake-cloudflare.ts';
import { BASE, PUBLIC, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { networkWith, type Network } from '#tests/agentctl/support/network.ts';

let tmp: string;
let done: () => void;
let net: Network;
let fake: FakeCloudflare;
let configPath: string;
// for each write, how many lines had been said when it was sent: its own line is the next one
let sentAt: number[];

beforeEach(() => {
  [tmp, done] = tempDir();
  net = networkWith({
    probe: { edgeCertificate: () => Effect.succeed([null, 'no certificate yet'] as [number | null, string]) },
  });
  mkdirSync(`${tmp}/secrets`);
  writeFileSync(`${tmp}/secrets/cf.token`, 'api-token');
  configPath = `${tmp}/cluster.toml`;
  fresh();
  quiet();
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

function fresh(): void {
  fake = new FakeCloudflare();
  sentAt = [];
  mock.restore();
  spyOn(globalThis, 'fetch').mockImplementation(((url: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET') !== 'GET') sentAt.push(OUT.changes.length);
    return fake.fetch(url, init);
  }) as typeof fetch);
}

const CLOUDFLARE = `\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\n`;

const SETUPS = {
  public: PUBLIC,
  private: BASE,
  'private with HTTPS and the frontend route': `${BASE.replace('team = "example"', 'team = "example"\nhttps = true')}
[hub]
t3_frontend_warp = true
`,
};

function write(text: string): void {
  writeFileSync(
    configPath,
    `${text.replace('data = "/srv/agentlab"', `data = "${tmp}"`)}${CLOUDFLARE}api_token_file = "${tmp}/secrets/cf.token"\n`,
  );
}

async function setup(dry = false): Promise<string[]> {
  OUT.reset();
  OUT.json = true;
  await Effect.runPromise(net.setup.setup(config.load(configPath), new Plan(dry), configPath));
  return OUT.changes.map((c) => c.change);
}

// how a dry run ends a write's line (the path of a new tunnel's has spaces)
const WRITE = /: (POST|PUT|PATCH|DELETE) \/.*$/;

describe.each(Object.entries(SETUPS))('a %s setup', (_name, text) => {
  beforeEach(() => {
    write(text);
  });

  test('says one line for every write', async () => {
    const lines = await setup();
    expect(sentAt.length).toBeGreaterThan(0);
    expect(new Set(sentAt).size).toBe(sentAt.length);
    expect(Math.max(...sentAt)).toBeLessThan(lines.length);
    expect(OUT.messages.join('\n')).not.toContain('no changes');
    expect(lines.join('\n')).not.toContain('@example.com');
  });

  test('says "no changes" when run again', async () => {
    await setup();
    const writes = fake.writes.length;
    expect(await setup()).toEqual([]);
    expect(OUT.messages).toContain('no changes');
    expect(fake.writes.length).toBe(writes);
  });

  test('a dry run writes nothing and plans the writes a run makes', async () => {
    const planned = (await setup(true)).filter((l) => WRITE.test(l)).map((l) => l.replace(WRITE, ''));
    expect(fake.writes).toEqual([]);
    fresh();
    write(text);
    const lines = await setup();
    expect(planned).toEqual(sentAt.map((n) => lines[n] ?? ''));
  });
});

test('a changed Gateway rule and people list say before and after, without addresses', async () => {
  write(BASE);
  await setup();
  const rule = fake.gateway[0] ?? {};
  rule['traffic'] = 'net.dst.ip == 10.0.0.1';
  rule['description'] = 'an older rule';
  write(BASE.replace(/owner = "[^"]+"/, 'owner = "new@example.com"'));
  const lines = (await setup()).join('\n');
  expect(lines).toContain('traffic net.dst.ip == 10.0.0.1 -> net.dst.ip == ');
  expect(lines).toMatch(/update Access policy to \d+ people.*\(was \d+ people/);
  expect(lines).not.toContain('@example.com');
});

test('a write cannot go around the line: the API a step holds only reads', () => {
  // writes go through NetworkApi.write, which needs the line's words; this fails the type check if that changes
  const posts: 'POST' extends Parameters<CloudflareApi['call']>[0] ? true : false = false;
  expect(posts).toBe(false);
});
