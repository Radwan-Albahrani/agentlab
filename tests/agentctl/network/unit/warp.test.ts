// The T3 desktop's frontend on Cloudflare's private network: the edge's address (`10.207.0.2`) on the frontend port, reached
// over WARP. Setup makes its tunnel IP route, Access destination, Gateway port and device-profile entry, each only
// agentlab's own, and doctor says what is missing (against a fake account).
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Plan } from '#agentctl/src/core/util.ts';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { FRONTEND_ENTRY } from '#agentctl/src/features/network/utils/names.ts';
import type { Fact } from '#agentctl/src/features/network/utils/types.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { FakeCloudflare } from '#tests/agentctl/support/fake-cloudflare.ts';
import { BASE, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { networkWith, type Network } from '#tests/agentctl/support/network.ts';

type Json = Record<string, unknown>;

const run = Effect.runPromise;
const EDGE = '10.207.0.2/32';
const ROUTE_COMMENT = 'agentlab-test';

let tmp: string;
let done: () => void;
let configPath: string;
let fake: FakeCloudflare;
let net: Network;
let text: string;

beforeEach(() => {
  [tmp, done] = tempDir();
  mkdirSync(`${tmp}/secrets`);
  writeFileSync(`${tmp}/secrets/cf.token`, 'api-token');
  configPath = `${tmp}/cluster.toml`;
  net = networkWith();
  fake = new FakeCloudflare();
  spyOn(globalThis, 'fetch').mockImplementation(fake.fetch as typeof fetch);
  quiet();
  text =
    BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) +
    `\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "${tmp}/secrets/cf.token"\n`;
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

const objs = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const withFrontend = (): void => {
  writeFileSync(configPath, `${text}\n[hub]\nt3_frontend_https_port = 8444\n`);
};
const withoutFrontend = (): void => {
  writeFileSync(configPath, text);
};

async function runSetup(plan = new Plan(false)): Promise<Cluster> {
  const cfg = config.load(configPath);
  await run(net.setup.setup(cfg, plan, configPath));
  return cfg;
}

// the message setup stopped with, '' when it did not stop
async function failure(): Promise<string> {
  try {
    await runSetup();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return '';
}

async function checks(): Promise<Record<string, Fact>> {
  return Object.fromEntries((await run(net.checks.clientOnly(config.load(configPath)))).map((c) => [c[0], c]));
}

const frontendFacts = (all: Record<string, Fact>): Record<string, boolean> =>
  Object.fromEntries(
    Object.entries(all)
      .filter(([id]) => id.startsWith('frontend-'))
      .map(([id, c]) => [id, c[1]]),
  );

const edgeRoutes = (): Json[] => fake.ipRoutes.filter((r) => r['network'] === EDGE);
const destinations = (): Json[] => objs(fake.apps.find((a) => a['name'] === 'agentlab-test')?.['destinations']);
const rule = (): string => String(fake.gateway.find((r) => String(r['name']).startsWith('agentlab-test'))?.['traffic']);
const entries = (profile: Json | undefined): Json[] => objs(profile?.['include']).filter((e) => e['address']);

// an account whose default profile sends everything it lists through the client (Include mode)
function includeMode(): void {
  fake.profile = { default: true, include: [{ host: 'intranet.example.com' }] };
}

describe('setup with the frontend on', () => {
  beforeEach(() => {
    withFrontend();
    includeMode();
  });

  test('routes the edge’s address over the tunnel, by agentlab’s comment, on the default network', async () => {
    await runSetup();
    expect(edgeRoutes()).toEqual([{ id: 'ip1', network: EDGE, tunnel_id: 't1', comment: ROUTE_COMMENT }]);
  });

  test('the Access application also covers the address on the frontend port, beside the names', async () => {
    await runSetup();
    expect(destinations()).toContainEqual({ type: 'private', cidr: EDGE, port_range: '8444' });
    expect(
      destinations()
        .filter((d) => d['hostname'])
        .map((d) => d['port_range']),
    ).toEqual(['80', '80']);
    expect(fake.apps.find((a) => a['name'] === 'agentlab-test')?.['allow_authenticate_via_warp']).toBe(true);
  });

  test('Gateway’s allow rule lets the frontend port through with 80 and 443', async () => {
    await runSetup();
    expect(rule()).toBe('net.dst.ip == 10.207.0.2 and net.dst.port in {80 443 8444}');
  });

  test('Include-mode profiles list the address, described as agentlab’s; Exclude-mode ones are never edited', async () => {
    const own = { host: 'intranet.example.com' };
    fake.profile = { default: true, include: [own] };
    fake.profiles = [{ policy_id: 'ops', name: 'Ops', exclude: [{ address: '10.0.0.0/8' }] }];
    await runSetup();
    expect(entries(fake.profile)).toEqual([{ address: EDGE, description: FRONTEND_ENTRY }]);
    expect(objs(fake.profile['include']).slice(0, 1)).toEqual([own]);
    expect(fake.profiles[0]).not.toHaveProperty('include');
    expect(fake.profiles[0]?.['exclude']).toEqual([{ address: '10.0.0.0/8' }]);
  });

  test('an Include entry that already covers the address is enough', async () => {
    fake.profile = { default: true, include: [{ address: '10.0.0.0/8', description: 'company network' }] };
    await runSetup();
    expect(entries(fake.profile)).toEqual([{ address: '10.0.0.0/8', description: 'company network' }]);
  });

  test('a second run changes nothing', async () => {
    await runSetup();
    const before = fake.writes.length;
    await runSetup();
    expect(fake.writes.slice(before)).toEqual([]);
  });

  test('a dry run reads and writes nothing', async () => {
    await runSetup(new Plan(true));
    expect(fake.writes).toEqual([]);
  });

  test('someone else’s route for the address stops setup, and is left alone', async () => {
    fake.ipRoutes.push({ id: 'theirs', network: EDGE, tunnel_id: 'other', comment: 'the shop' });
    expect(await failure()).toContain("not agentlab's");
    expect(fake.ipRoutes).toHaveLength(1);
  });

  test('agentlab’s own route to another tunnel is replaced', async () => {
    fake.ipRoutes.push({ id: 'old', network: EDGE, tunnel_id: 'gone', comment: ROUTE_COMMENT });
    await runSetup();
    expect(edgeRoutes().map((r) => [r['tunnel_id'], r['comment']])).toEqual([['t1', ROUTE_COMMENT]]);
  });

  test('a token that may not manage tunnel IP routes is told which permission to add', async () => {
    fake.denied.add('/teamnet/routes');
    const error = await failure();
    expect(error).toContain('may not manage tunnel IP routes');
    expect(error).toContain('Cloudflare One Networks');
  });
});

describe('setup with the frontend off', () => {
  beforeEach(() => {
    withoutFrontend();
    includeMode();
  });

  test('makes none of it, and asks a token that never needed the route for nothing', async () => {
    fake.denied.add('/teamnet/routes');
    await runSetup();
    expect(fake.ipRoutes).toEqual([]);
    expect(destinations().some((d) => d['cidr'])).toBe(false);
    expect(rule()).toBe('net.dst.ip == 10.207.0.2 and net.dst.port in {80 443}');
    expect(entries(fake.profile)).toEqual([]);
    expect(Object.keys(await checks()).filter((id) => id.startsWith('frontend-'))).toEqual([]);
  });

  test('turning it off removes only what agentlab made for it', async () => {
    withFrontend();
    fake.ipRoutes.push(
      { id: 'theirs', network: '10.99.0.0/24', tunnel_id: 'other', comment: 'the shop' },
      { id: 'mine-other', network: '10.98.0.0/24', tunnel_id: 't1', comment: ROUTE_COMMENT },
    );
    fake.profile = {
      default: true,
      include: [{ host: 'intranet.example.com' }, { address: '10.50.0.0/16', description: 'someone else' }],
    };
    await runSetup();
    expect(edgeRoutes()).toHaveLength(1);
    expect(entries(fake.profile).map((e) => e['address'])).toEqual(['10.50.0.0/16', EDGE]);

    withoutFrontend();
    await runSetup();
    expect(fake.ipRoutes.map((r) => String(r['id'])).sort((a, b) => a.localeCompare(b))).toEqual([
      'mine-other',
      'theirs',
    ]);
    expect(entries(fake.profile)).toEqual([{ address: '10.50.0.0/16', description: 'someone else' }]);
    expect(destinations().some((d) => d['cidr'])).toBe(false);
    expect(rule()).toBe('net.dst.ip == 10.207.0.2 and net.dst.port in {80 443}');
  });

  test('an entry a person made for the address, without agentlab’s description, stays', async () => {
    fake.profile = { default: true, include: [{ host: 'a.example.com' }, { address: EDGE, description: 'mine' }] };
    await runSetup();
    expect(entries(fake.profile)).toEqual([{ address: EDGE, description: 'mine' }]);
  });
});

describe('doctor', () => {
  beforeEach(async () => {
    withFrontend();
    includeMode();
    await runSetup();
  });

  test('is satisfied once setup has run', async () => {
    expect(frontendFacts(await checks())).toEqual({
      'frontend-route': true,
      'frontend-access': true,
      'frontend-gateway': true,
      'frontend-profile': true,
    });
  });

  test('each missing piece is its own fact, with the command that fixes it', async () => {
    fake.ipRoutes = [];
    const app = fake.apps.find((a) => a['name'] === 'agentlab-test') ?? {};
    app['destinations'] = objs(app['destinations']).filter((d) => !d['cidr']);
    fake.gateway = fake.gateway.map((r) => ({
      ...r,
      traffic: 'net.dst.ip == 10.207.0.2 and net.dst.port in {80 443}',
    }));
    fake.profile = { default: true, include: [{ host: 'intranet.example.com' }] };
    const all = await checks();
    expect(frontendFacts(all)).toEqual({
      'frontend-route': false,
      'frontend-access': false,
      'frontend-gateway': false,
      'frontend-profile': false,
    });
    for (const id of ['frontend-route', 'frontend-access', 'frontend-gateway', 'frontend-profile']) {
      expect(all[id]?.[3]).toContain('agentctl cloudflare setup');
    }
  });

  test('an Exclude-mode profile that keeps the address out of the client is an error, and never edited', async () => {
    fake.profiles = [{ policy_id: 'ops', name: 'Ops', exclude: [{ address: '10.0.0.0/8' }] }];
    const all = await checks();
    expect(all['frontend-excluded']?.[1]).toBe(false);
    expect(all['frontend-excluded']?.[2]).toContain("the 'Ops' device profile excludes 10.0.0.0/8");
    expect(all['frontend-excluded']?.[4]).toBe('error');
    expect(all['frontend-excluded']?.[3]).toContain('never edits an Exclude list');
    await runSetup();
    expect(fake.profiles[0]?.['exclude']).toEqual([{ address: '10.0.0.0/8' }]);
    expect(fake.profiles[0]).not.toHaveProperty('include');
  });

  test('an Exclude entry that does not cover the address is fine', async () => {
    fake.profiles = [{ policy_id: 'ops', name: 'Ops', exclude: [{ address: '192.168.0.0/16' }] }];
    expect(await checks()).not.toHaveProperty('frontend-excluded');
  });
});
