// Agents' public URLs: `agentlab expose` is a request on the agent-requests intake, done by a `request` job for the agent
// whose disk it is on; it is served only once the owner's signed approval from the hub names it.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { exposeButton, PUBLIC_READY, type PublicRoute } from '@agentlab/cluster';
import { signApproval } from '@agentlab/contracts/approval';
import {
  newRequestId,
  REQUESTS_DIR,
  writeRequest,
  type PublicRequest,
  type Request,
  type Result,
} from '@agentlab/requests';
import { app } from '../src/api/server.ts';
import type { Queues } from '../src/jobs/enqueue.ts';
import { requestJobRun } from '../src/jobs/requests.ts';
import { intake } from '../src/watch/agent-requests.ts';
import { approveRoute, listRoutes, loadRoutes, removeRoute, syncPublic } from '../src/watch/expose.ts';
import { fakeHost, fakeJob, type Fake } from './helpers.ts';

let fake: Fake;
let hubKey: string; // the hub's private key: in the hub's secrets, never in an agent
const HOSTNAME = '{name}-{agent}.example.com';

function keyPair(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function ready(ok = true, hostname = HOSTNAME): void {
  mkdirSync(fake.host.paths.state, { recursive: true });
  writeFileSync(join(fake.host.paths.state, PUBLIC_READY), JSON.stringify({ ok, why: 'no DNS', at: 1, hostname }));
}

beforeEach(() => {
  fake = fakeHost();
  fake.cfg = { ...fake.cfg, public: { enabled: true, zone: 'example.com', hostname: HOSTNAME } };
  const keys = keyPair();
  hubKey = keys.privatePem;
  for (const a of fake.cfg.agents) {
    mkdirSync(join(fake.host.paths.data, 'approvers', a.id), { recursive: true });
    writeFileSync(join(fake.host.paths.data, 'approvers', a.id, 'hub.pub'), keys.publicPem);
  }
  ready();
});

afterEach(() => {
  rmSync(fake.host.paths.data, { recursive: true, force: true });
});

function home(agent: string): string {
  return join(fake.cfg.agents.find((a) => a.id === agent)?.path ?? '', 'home');
}

type Ask = PublicRequest extends infer T ? (T extends unknown ? Omit<T, 'id' | 'at'> : never) : never;

// The request written on the agent's disk, taken by the intake, run as its job; the agent's answer.
async function ask(agent: string, request: Ask): Promise<Result> {
  const id = newRequestId();
  writeRequest(home(agent), { ...request, id, at: Date.now() });
  const queued: [string, Request][] = [];
  await intake(fake.host, async (a, r) => {
    await Promise.resolve();
    queued.push([a, r]);
  });
  for (const [a, r] of queued) await requestJobRun(fake.host, fakeJob(`request-${a}-${r.id}`), a, r);
  return JSON.parse(readFileSync(join(home(agent), '.agentlab', 'results', `${id}.json`), 'utf8')) as Result;
}

const edgeRouters = (): string[] => {
  const text = readFileSync(join(fake.host.paths.rendered, 'edge', 'public.yml'), 'utf8');
  const doc = JSON.parse(text.slice(text.indexOf('\n') + 1)) as { http: { routers: Record<string, unknown> } };
  return Object.keys(doc.http.routers);
};

const route = (agent: string, name: string): PublicRoute => {
  const found = loadRoutes(fake.host).find((r) => r.agent === agent && r.name === name);
  if (!found) throw new Error(`no route ${agent}/${name}`);
  return found;
};

// What the hub signs when the owner presses Approve on what the page showed them.
function approval(r: PublicRoute, o: { key?: string; at?: number; by?: string } = {}): string {
  const button = exposeButton({ ...r, by: o.by ?? 'sara@example.com' });
  return signApproval(o.key ?? hubKey, 'hub', button, o.at ?? Date.now() / 1000);
}

describe('expose: the intake and its job', () => {
  test('an expose is a request job; it is saved pending, never served, and answered with where to approve it', async () => {
    const queued: [string, Request][] = [];
    writeRequest(home('sara'), { id: newRequestId(), action: 'expose', name: 'app', port: 8080, at: 1 });
    await intake(fake.host, async (a, r) => {
      await Promise.resolve();
      queued.push([a, r]);
    });
    expect(queued.map(([a, r]) => [a, r.action])).toEqual([['sara', 'expose']]);
    expect(existsSync(join(home('sara'), REQUESTS_DIR))).toBe(true);
    const got = await ask('sara', { action: 'expose', name: 't3', port: 3773 });
    expect(got.ok).toBe(true);
    expect(got.message).toBe(
      "waiting for sara@example.com's approval in the hub: https://agents-hub.example.com/agents/sara#public",
    );
    expect(got.data).toEqual({
      name: 't3',
      url: 'https://t3-sara.example.com/api/hooks/',
      status: 'pending',
      live: false,
    });
    expect(edgeRouters()).toEqual([]);
    const mine = JSON.parse(readFileSync(join(home('sara'), '.agentlab', 'exposed.json'), 'utf8')) as {
      routes: { name: string; status: string; live: boolean }[];
    };
    expect(mine.routes.map((r) => [r.name, r.status, r.live])).toEqual([['t3', 'pending', false]]);
  });

  test("a request naming another agent is the writer's: the agent is the disk the file is on", async () => {
    const id = newRequestId();
    mkdirSync(join(home('omar'), REQUESTS_DIR), { recursive: true });
    writeFileSync(
      join(home('omar'), REQUESTS_DIR, `${id}.json`),
      JSON.stringify({ id, action: 'expose', name: 'app', port: 8080, at: 1, agent: 'sara' }),
    );
    const queued: [string, Request][] = [];
    await intake(fake.host, async (a, r) => {
      await Promise.resolve();
      queued.push([a, r]);
    });
    expect(queued.map(([a]) => a)).toEqual(['omar']);
  });

  test('refusals: internal ports, bad names, public off', async () => {
    expect((await ask('sara', { action: 'expose', name: 'term', port: 7681 })).message).toContain('never public');
    expect((await ask('sara', { action: 'expose', name: 'Bad_Name', port: 8080 })).ok).toBe(false);
    fake.cfg = { ...fake.cfg, public: { ...fake.cfg.public, enabled: false } };
    expect((await ask('sara', { action: 'expose', name: 'app', port: 8080 })).message).toContain('off');
    expect(loadRoutes(fake.host)).toEqual([]);
  });

  test("an agent can't remove another's route; unexpose needs no approval", async () => {
    await ask('sara', { action: 'expose', name: 'app', port: 8080 });
    expect(approveRoute(fake.host, approval(route('sara', 'app'))).ok).toBe(true);
    expect(await ask('omar', { action: 'unexpose', name: 'app' })).toMatchObject({ ok: false });
    expect(await ask('sara', { action: 'unexpose', name: 'app' })).toMatchObject({ ok: true });
    expect(loadRoutes(fake.host)).toEqual([]);
    expect(edgeRouters()).toEqual([]);
  });
});

describe("the owner's approval", () => {
  test('a signed, fresh approval of this exact route serves it, live once the public side is ready', async () => {
    await ask('sara', { action: 'expose', name: 'app', port: 8080 });
    const done = approveRoute(fake.host, approval(route('sara', 'app')));
    expect(done).toEqual({ ok: true, message: 'port 8080 is public at https://app-sara.example.com' });
    expect(route('sara', 'app')).toMatchObject({ status: 'approved', approvedBy: 'sara@example.com' });
    expect(edgeRouters()).toEqual(['public-sara_app']);
    expect(listRoutes(fake.host).map((r) => [r.name, r.status, r.live])).toEqual([['app', 'approved', true]]);
    // asked again with the same port and path: still approved, no new approval
    expect((await ask('sara', { action: 'expose', name: 'app', port: 8080 })).data).toMatchObject({
      status: 'approved',
      live: true,
    });
  });

  test('refused: unsigned, signed by another key, stale, used twice, or for another route', async () => {
    await ask('sara', { action: 'expose', name: 'app', port: 8080 });
    await ask('omar', { action: 'expose', name: 'app', port: 9000 });
    const r = route('sara', 'app');
    const forged = keyPair().privatePem; // a key an agent could make: not the hub's
    expect(approveRoute(fake.host, 'not.a-token').message).toBe('the approval is not signed by the hub');
    expect(approveRoute(fake.host, approval(r, { key: forged })).message).toBe('the approval is not signed by the hub');
    expect(approveRoute(fake.host, approval(r, { at: Date.now() / 1000 - 3600 })).message).toBe('the approval ran out');
    expect(approveRoute(fake.host, approval({ ...r, port: 9999 })).message).toBe('the route changed since you saw it');
    expect(approveRoute(fake.host, approval({ ...r, path: '/x' })).message).toBe('the route changed since you saw it');
    expect(approveRoute(fake.host, approval({ ...r, at: r.at - 1 })).message).toBe(
      'the route changed since you saw it',
    );
    expect(approveRoute(fake.host, approval({ ...r, name: 'other' })).message).toContain('no public route other');
    const other = signApproval(hubKey, 'hub', { action: 'watch_merge', value: 'sara|app|8080||1|x' });
    expect(approveRoute(fake.host, other).message).toBe('the approval is for something else');
    expect(edgeRouters()).toEqual([]);
    const once = approval(r);
    expect(approveRoute(fake.host, once).ok).toBe(true);
    // the same approval again, once the route is pending again on the same request: used up
    const routes = loadRoutes(fake.host).map((x) => (x.agent === 'sara' ? { ...x, status: 'pending' as const } : x));
    writeFileSync(join(fake.host.paths.state, 'public-routes.json'), JSON.stringify({ routes }));
    expect(approveRoute(fake.host, once).message).toBe('the approval was used already');
    expect(route('omar', 'app').status).toBe('pending');
  });

  test('re-exposing the name on another port or path needs a new approval, and is not served meanwhile', async () => {
    await ask('sara', { action: 'expose', name: 'app', port: 8080 });
    const first = route('sara', 'app');
    approveRoute(fake.host, approval(first));
    const moved = await ask('sara', { action: 'expose', name: 'app', port: 8081 });
    expect(moved.data).toMatchObject({ status: 'pending' });
    expect(edgeRouters()).toEqual([]);
    expect(approveRoute(fake.host, approval(first)).message).toBe('the route changed since you saw it');
    const withPath = await ask('sara', { action: 'expose', name: 'app', port: 8081, path: '/hook' });
    expect(withPath.data).toMatchObject({ status: 'pending' });
  });

  test('approved but the public side is not ready: saved, not live yet, and why', async () => {
    ready(false);
    await ask('sara', { action: 'expose', name: 'app', port: 8080 });
    expect(approveRoute(fake.host, approval(route('sara', 'app'))).message).toBe('saved, not live yet: no DNS');
    expect((await ask('sara', { action: 'expose', name: 'app', port: 8080 })).message).toBe(
      'saved, not live yet: no DNS',
    );
    ready(true, '{name}.{agent}.pub.example.com'); // set up for another pattern
    expect(listRoutes(fake.host)[0]?.why).toContain('hostname changed since the last agentctl apply');
    rmSync(join(fake.host.paths.state, PUBLIC_READY));
    expect(listRoutes(fake.host)[0]?.why).toContain('agentctl apply');
  });
});

describe('routes kept and removed', () => {
  test('the owner or an admin removes any route; the edge and the agent list follow', async () => {
    await ask('sara', { action: 'expose', name: 'app', port: 8080 });
    approveRoute(fake.host, approval(route('sara', 'app')));
    expect(removeRoute(fake.host, 'sara', 'app', 'admin@example.com')).toEqual({
      ok: true,
      message: 'app of sara is no longer public',
    });
    expect(edgeRouters()).toEqual([]);
    expect(removeRoute(fake.host, 'sara', 'app', 'admin@example.com').ok).toBe(false);
  });

  test("a removed agent's routes are dropped for good: a new agent with its id inherits none", async () => {
    await ask('sara', { action: 'expose', name: 'app', port: 8080 });
    approveRoute(fake.host, approval(route('sara', 'app')));
    const all = fake.cfg.agents;
    fake.cfg = { ...fake.cfg, agents: all.filter((a) => a.id !== 'sara') };
    syncPublic(fake.host);
    const saved = JSON.parse(readFileSync(join(fake.host.paths.state, 'public-routes.json'), 'utf8')) as {
      routes: unknown[];
    };
    expect(saved.routes).toEqual([]);
    fake.cfg = { ...fake.cfg, agents: all }; // a new sara
    syncPublic(fake.host);
    expect(loadRoutes(fake.host)).toEqual([]);
    expect(edgeRouters()).toEqual([]);
  });

  test('with [public] off the host writes no agent lists, edge file or view, and removes the ones it wrote', async () => {
    await ask('sara', { action: 'expose', name: 'app', port: 8080 });
    const list = join(home('sara'), '.agentlab', 'exposed.json');
    expect(existsSync(list)).toBe(true);
    fake.cfg = { ...fake.cfg, public: { ...fake.cfg.public, enabled: false } };
    syncPublic(fake.host);
    expect(existsSync(list)).toBe(false);
    expect(existsSync(join(home('omar'), '.agentlab', 'exposed.json'))).toBe(false);
    expect(existsSync(join(fake.host.paths.rendered, 'edge', 'public.yml'))).toBe(false);
    expect(existsSync(join(fake.host.paths.rendered, 'public-routes.json'))).toBe(false);
  });

  test('a link in place of the agent folder is never followed', () => {
    mkdirSync(join(fake.host.paths.data, 'elsewhere'));
    symlinkSync(join(fake.host.paths.data, 'elsewhere'), join(home('sara'), '.agentlab'));
    expect(() => {
      syncPublic(fake.host);
    }).not.toThrow();
    expect(existsSync(join(fake.host.paths.data, 'elsewhere', 'exposed.json'))).toBe(false);
  });
});

describe('the host API for the hub and agentctl', () => {
  const noQueues = { host: {}, 'host-requests': {}, 'host-chores': {}, 'host-network': {} } as unknown as Queues;

  test('list, approve with the signed approval only, remove', async () => {
    await ask('sara', { action: 'expose', name: 'app', port: 8080 });
    const server = app(fake.host, noQueues);
    try {
      const post = async (url: string, payload: object) => {
        const res = await server.inject({ method: 'POST', url, payload });
        return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
      };
      const listed = await server.inject({ method: 'GET', url: '/api/host/public' });
      expect(listed.json<{ routes: { name: string; status: string }[] }>().routes).toMatchObject([
        { agent: 'sara', name: 'app', status: 'pending', live: false },
      ]);
      const forged = signApproval(keyPair().privatePem, 'hub', exposeButton({ ...route('sara', 'app'), by: 'x' }));
      expect((await post('/api/host/public/approve', { approval: forged })).body).toMatchObject({ ok: false });
      expect((await post('/api/host/public/approve', { approval: approval(route('sara', 'app')) })).body).toMatchObject(
        {
          ok: true,
        },
      );
      expect(edgeRouters()).toEqual(['public-sara_app']);
      expect((await post('/api/host/public/remove', { agent: 'nobody', name: 'app', by: 'a' })).status).toBe(404);
      expect((await post('/api/host/public/remove', { agent: 'sara', name: 'app', by: 'a' })).body).toMatchObject({
        ok: true,
      });
      expect(edgeRouters()).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
