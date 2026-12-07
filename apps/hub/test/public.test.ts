// An agent's public URLs on the hub: the host watcher's view (<data>/rendered/public-routes.json), each route with where
// it stands; the owner's (or an admin's) Approve signs exactly what the page showed, and Decline or Remove take it off.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { exposeParts } from '@agentlab/cluster';
import { readApproval } from '@agentlab/contracts/approval';
import { overview, publicRoutesOf } from '../src/screens/home.ts';
import { editCluster, get, post, proved, testHub, viewAs, type Answer, type TestHub } from './harness.ts';

const pending = {
  agent: 'sara',
  name: 'app',
  port: 8080,
  path: '',
  url: 'https://app-sara.example.com',
  at: 1_700_000_000_000,
  status: 'pending',
  live: false,
  why: "waiting for sara@example.com's approval",
};
const live = {
  ...pending,
  name: 't3',
  port: 3773,
  path: '/api/hooks/',
  url: 'https://t3-sara.example.com/api/hooks/',
  status: 'approved',
  approvedAt: 1_700_000_100_000,
  approvedBy: 'sara@example.com',
  live: true,
  why: '',
};
const notLive = { ...live, name: 'api', port: 3000, path: '/webhook', live: false, why: 'no DNS for the zone yet' };

test("an agent's page lists only its own public routes with where they stand; a missing or broken file is none", () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-public-'));
  try {
    expect(publicRoutesOf(dir, 'sara')).toEqual([]);
    const omar = { ...pending, agent: 'omar', name: 'demo' };
    // agentctl's render writes the view without live and why: not live until the watcher says so
    const { live: _l, why: _w, ...rendered } = { ...live, agent: 'sara', name: 'old' };
    writeFileSync(join(dir, 'public-routes.json'), JSON.stringify([pending, live, omar, rendered, { junk: 1 }]));
    expect(publicRoutesOf(dir, 'sara').map((r) => [r.name, r.status, r.live])).toEqual([
      ['app', 'pending', false],
      ['t3', 'approved', true],
      ['old', 'approved', false],
    ]);
    writeFileSync(join(dir, 'public-routes.json'), '{broken');
    expect(publicRoutesOf(dir, 'sara')).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('approve, decline and remove on the hub', () => {
  let t: TestHub;
  let pub: string;
  beforeEach(() => {
    t = testHub();
    t.up.usage.at = Date.now() / 1000;
    const keys = generateKeyPairSync('ed25519');
    mkdirSync(dirname(t.env.approvalKey), { recursive: true });
    writeFileSync(t.env.approvalKey, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    pub = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    editCluster(t, (conf) => {
      conf['public'] = { enabled: true, zone: 'example.com', hostname: '{name}-{agent}.example.com' };
    });
    mkdirSync(t.env.rendered, { recursive: true });
    writeFileSync(join(t.env.rendered, 'public-routes.json'), JSON.stringify([pending, live, notLive]));
  });
  afterEach(() => {
    rmSync(t.root, { recursive: true, force: true });
  });

  const said = (a: Answer): unknown => {
    const body = a.json as { message?: unknown; error?: unknown };
    return a.status === 200 ? body.message : body.error;
  };

  test("the owner's Approve carries the hub's signed approval of the route as shown, and who approved it", async () => {
    const shown = { name: 'app', port: 8080, path: '', at: pending.at, approval: 'forged' };
    const answer = await post(t, '/api/agents/sara/public/approve', shown, proved('sara@example.com'));
    expect(said(answer)).toBe('port 8080 is public at https://app-sara.example.com');
    const asked = t.up.hostAsked.find((a) => a.path === '/api/host/public/approve');
    const token = String((asked?.body as { approval?: unknown } | undefined)?.approval);
    expect(token).not.toBe('forged'); // never the browser's
    const approval = readApproval(token, (by) => (by === 'hub' ? pub : ''));
    expect(approval?.action).toBe('public_expose');
    expect(exposeParts(approval?.value ?? '')).toEqual({
      agent: 'sara',
      name: 'app',
      port: 8080,
      path: '',
      at: pending.at,
      by: 'sara@example.com',
    });
  });

  test('an admin may approve or remove; another person may not; Decline and Remove need no approval', async () => {
    const body = { name: 'app', port: 8080, path: '', at: pending.at };
    expect((await post(t, '/api/agents/sara/public/approve', body, proved('admin@example.com', '1'))).status).toBe(200);
    expect((await post(t, '/api/agents/sara/public/approve', body, proved('omar@example.com'))).status).toBeGreaterThan(
      399,
    );
    expect(said(await post(t, '/api/agents/sara/public/decline', { name: 'app' }, proved('sara@example.com')))).toBe(
      'Declined: app stays private.',
    );
    expect(
      said(await post(t, '/api/agents/sara/public/remove', { name: 't3' }, proved('admin@example.com', '1'))),
    ).toBe('t3 of sara is no longer public');
    expect(t.up.hostAsked.filter((a) => a.path === '/api/host/public/remove').map((a) => a.body)).toEqual([
      { agent: 'sara', name: 'app', by: 'sara@example.com' },
      { agent: 'sara', name: 't3', by: 'admin@example.com' },
    ]);
    expect(
      said(await post(t, '/api/agents/sara/public/approve', { name: 'app', port: 'x' }, proved('sara@example.com'))),
    ).toBe('That is not a public route.');
  });

  test("the agent page shows each route's standing; a pending one is in its owner's Needs you, counted", async () => {
    const page = (await get(t, '/api/agents/sara', proved('sara@example.com'))).json as {
      public: { name: string; status: string; live: boolean; why: string }[];
    };
    expect(page.public.map((r) => [r.name, r.status, r.live, r.why])).toEqual([
      ['app', 'pending', false, "waiting for sara@example.com's approval"],
      ['t3', 'approved', true, ''],
      ['api', 'approved', false, 'no DNS for the zone yet'],
    ]);
    const needs = async (email: string) =>
      (
        (await overview(viewAs(t, email))) as { needs: { title: string; count: number; to: string | null }[] }
      ).needs.filter((n) => n.to === '/agents/sara#public');
    expect((await needs('sara@example.com')).map((n) => [n.title, n.count])).toEqual([
      ['sara wants to make app public', 1],
    ]);
    expect(await needs('admin@example.com')).toEqual([]);
  });
});
