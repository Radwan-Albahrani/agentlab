// The hub's routes and the jobs they hand the host and the companions (hub/tests/test_hub.py Routes): unknown things
// are 404, agents' pages come from their Accounts app, and every change goes out as a checked job, never a file.
import { beforeEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Nudge } from '@agentlab/contracts/accounts';
import * as actions from '../src/actions.ts';
import { accessSetup } from '../src/screens/system.ts';
import { editCluster, get, post, proved, refusal, testHub, viewAs, type Answer, type TestHub } from './harness.ts';

type Json = Record<string, unknown>;
const ADMIN = proved('admin@example.com');
const SARA = proved('sara@example.com');

let t: TestHub;
beforeEach(() => {
  t = testHub();
  t.up.usage.at = Date.now() / 1000; // the host watcher's last look is recent
});

const local = (): ReturnType<typeof viewAs> => viewAs(t);
const act = (name: string, what: string, b: Json = {}): Promise<string> =>
  actions.companion(t.hub, local().ctx, name, what, b);
const manage = (what: string, b: Json): Promise<string> => actions.manage(t.hub, local().ctx, what, b);

function said(a: Answer): unknown {
  const body = a.json as { message?: unknown; error?: unknown };
  return a.status === 200 ? body.message : body.error;
}

describe('routes', () => {
  test('an unknown agent or companion is 404', async () => {
    for (const path of ['/api/agents/nobody', '/api/agents/nobody/accounts', '/api/companions/nobody']) {
      expect([path, (await get(t, path, ADMIN)).status]).toEqual([path, 404]);
    }
  });

  test('the accounts page comes from the agent', async () => {
    const page = (await get(t, '/api/agents/admin/accounts', ADMIN)).json as Json;
    expect(page['agent']).toBe('admin');
    expect(String(page['browserUrl'])).toStartWith('https://agents.example.com/_agentlab/view/admin');
  });

  test("an agent's scheduled nudges, and nudge now", async () => {
    const listed = ((await get(t, '/api/agents/admin/nudges', ADMIN)).json as { nudges: Json[] }).nudges;
    const nudges = new Map(listed.map((n) => [n['run'], n]));
    expect(Object.fromEntries([...nudges].map(([r, n]) => [String(r), n['state']]))).toEqual({
      r1: 'scheduled',
      r2: 'sent',
      r3: 'failed',
    });
    expect('link' in (nudges.get('r1') ?? {})).toBe(true);
    expect(said(await post(t, '/api/agents/admin/nudges/now', { run: 'r1', other: 'x' }, ADMIN))).toBe(
      'Said continue.',
    );
    expect((await post(t, '/api/agents/admin/nudges/now', { run: 'r1' }, ADMIN)).status).toBe(400); // already sent
  });

  test('nudge all says continue to every open one, then has nothing left', async () => {
    expect(said(await post(t, '/api/agents/admin/nudges/all', {}, ADMIN))).toBe('Said continue to 2 chats.');
    expect((await post(t, '/api/agents/admin/nudges/all', {}, ADMIN)).status).toBe(400);
  });

  test('nudge all leaves settled chats alone and says so', async () => {
    t.up.settled.add('r3');
    expect(said(await post(t, '/api/agents/admin/nudges/all', {}, ADMIN))).toBe(
      'Said continue to 1 chat. Left 1 chat alone: settled.',
    );
    expect(t.up.nudges['admin']?.['r3']?.state).toBe('dropped');
    t.up.nudges['admin'] = { r4: { ...(t.up.nudges['admin']?.['r2'] as Nudge), run: 'r4', state: 'scheduled' } };
    t.up.settled.add('r4');
    expect(said(await post(t, '/api/agents/admin/nudges/all', {}, ADMIN))).toBe('Left 1 chat alone: settled.');
  });

  test("don't continue cancels an open nudge, undo schedules it again, and neither works twice", async () => {
    const state = () => t.up.nudges['admin']?.['r1']?.state;
    expect(said(await post(t, '/api/agents/admin/nudges/cancel', { run: 'r1' }, ADMIN))).toBe("It won't be continued.");
    expect(state()).toBe('cancelled');
    expect(said(await post(t, '/api/agents/admin/nudges/cancel', { run: 'r1' }, ADMIN))).toBe(
      'nothing is waiting to be nudged there',
    );
    expect(said(await post(t, '/api/agents/admin/nudges/now', { run: 'r1' }, ADMIN))).toBe(
      'nothing is waiting to be nudged there',
    );
    expect(said(await post(t, '/api/agents/admin/nudges/all', {}, ADMIN))).toBe('Said continue to 1 chat.'); // r3 only
    expect(state()).toBe('cancelled');
    expect(said(await post(t, '/api/agents/admin/nudges/restore', { run: 'r1' }, ADMIN))).toBe('Scheduled again.');
    expect(state()).toBe('scheduled');
    expect((await post(t, '/api/agents/admin/nudges/restore', { run: 'r1' }, ADMIN)).status).toBe(400);
    expect((await post(t, '/api/agents/admin/nudges/cancel', { run: 'r2' }, ADMIN)).status).toBe(400); // already sent
  });

  test('a deploy is a job for the host', async () => {
    expect(await actions.configDeploy(t.hub, local().ctx, { id: 'agentlab-agent-sara' })).toContain('Deploying');
    expect(t.up.manageAsked).toEqual([{ by: 'local', job: { op: 'stack.deploy', stack: 'agentlab-agent-sara' } }]);
    await refusal(actions.configDeploy(t.hub, local().ctx, { id: '../etc' }));
  });

  test('removing a companion is a job for the host', async () => {
    await act('scout', 'remove');
    expect(t.up.manageAsked).toEqual([{ by: 'local', job: { op: 'companion.remove', companion: 'scout' } }]);
  });

  test('a channel search that misses asks the companion to read its channels again', async () => {
    expect(await act('scout', 'channels')).toContain('Refreshing');
    expect(t.background.asks).toContainEqual(['scout', { type: 'channels' }]);
  });

  test('"send me a test" asks the companion on one of its apps', async () => {
    expect(await act('scout', 'test', { app: 'slack' })).toContain('test message on Slack');
    expect(t.background.asks).toContainEqual(['scout', { type: 'test', app: 'slack' }]);
    await refusal(act('scout', 'test', { app: 'telegram' })); // not on it
  });

  test("linking WhatsApp is the owner's alone, and the card shows only what's still good", async () => {
    const card = join(t.hub.companions.folder('scout'), 'whatsapp-link.json');
    const asAdmin = (b: Json = {}): Promise<string> =>
      actions.companion(t.hub, viewAs(t, 'admin@example.com').ctx, 'scout', 'whatsapp-link', b);
    expect(await refusal(asAdmin())).toContain('not on WhatsApp');
    editCluster(t, (conf) => {
      for (const c of conf['companions'] as Json[]) if (c['name'] === 'scout') c['apps'] = ['slack', 'whatsapp'];
    });
    expect(await asAdmin()).toContain('QR code');
    expect(await asAdmin({ phone: '+49 (170) 123-4567' })).toContain('code');
    expect(await refusal(asAdmin({ phone: '12' }))).toContain('country code');
    const links = t.background.asks
      .map(([, a]) => a)
      .filter((a) => a.type === 'whatsapp_link')
      .map((a) => a.phone);
    expect(links.sort()).toEqual(['', '491701234567']);
    const shown = async (): Promise<unknown> =>
      ((await get(t, '/api/companions/scout/whatsapp', ADMIN)).json as Json)['link'];
    expect(await shown()).toBeNull();
    const now = Date.now() / 1000;
    writeFileSync(card, JSON.stringify({ state: 'qr', qr: 'data:image/png;base64,AA', expires: now + 30 }));
    expect((await shown()) as Json).toMatchObject({ state: 'qr' });
    writeFileSync(card, JSON.stringify({ state: 'qr', qr: 'data:image/png;base64,AA', expires: now - 1 }));
    expect(await shown()).toBeNull(); // expired: the card offers the buttons again
    writeFileSync(card, JSON.stringify({ state: 'failed', error: 'no websocket', at: now }));
    expect((await shown()) as Json).toMatchObject({ error: 'no websocket' });
    // an admin sees the companion, but isn't its owner
    editCluster(t, (conf) => {
      (conf['auth'] as Json)['admins'] = ['admin@example.com', 'boss@example.com'];
    });
    expect((await get(t, '/api/companions/scout/whatsapp', proved('boss@example.com'))).status).toBe(403);
    const boss = viewAs(t, 'boss@example.com').ctx;
    expect(await refusal(actions.companion(t.hub, boss, 'scout', 'whatsapp-link', {}))).toContain('Only the person');
  });

  test('restarting a companion finds its container', async () => {
    await act('scout', 'restart');
    expect(t.up.restarted).toEqual(['companion-scout']);
  });

  test('Manage agents queues checked jobs for the host', async () => {
    expect(await manage('add', { id: 'lina', email: 'Lina@Example.com', memory: '8g' })).toContain('Adding lina');
    expect(t.up.manageAsked).toEqual([
      { by: 'local', job: { op: 'agent.add', id: 'lina', email: 'lina@example.com', memory: '8g' } },
    ]);
    for (const [what, body] of [
      ['add', { id: 'sara', email: 'x@example.com' }], // taken
      ['add', { id: 'Bad Name', email: 'x@example.com' }],
      ['add', { id: 'gate', email: 'x@example.com' }], // the cluster's own service
      ['add', { id: 'ok', email: 'nope' }],
      ['resize', { id: 'sara', memory: 'lots' }],
      ['resize', { id: 'nobody', memory: '8g' }],
      ['remove', { id: 'sara', deleteData: true, confirm: 'wrong' }],
      ['remove', { id: 'admin' }], // has a companion
    ] as const) {
      await refusal(manage(what, body));
    }
    await manage('remove', { id: 'lab', deleteData: true, confirm: 'lab' });
    expect(t.up.manageAsked.at(-1)?.job).toEqual({ op: 'agent.remove', id: 'lab', deleteData: true });
    const sizes = await actions.diskSizes(t.hub, local().ctx, { personSize: 'auto', hostReserve: '64g' });
    expect(sizes).toContain('Resizing disks');
    await refusal(actions.diskSizes(t.hub, local().ctx, { personSize: 'huge' }));
  });

  test('nothing changes while the host watcher is not running', async () => {
    t.up.usage.at = Date.now() / 1000 - 3600;
    t.hub.host.forget();
    expect(await refusal(manage('add', { id: 'lina', email: 'lina@example.com' }))).toContain('not running');
    expect(t.up.manageAsked).toEqual([]);
  });

  test('a published setup adds agents for its one person', async () => {
    editCluster(t, (conf) => {
      conf['agents'] = (conf['agents'] as Json[]).map((a) => ({
        ...a,
        owner: 'admin@example.com',
        publish: { t3: 7101 },
      }));
    });
    expect(accessSetup(local().ctx)['fixedOwner']).toBe('admin@example.com');
    expect(await refusal(manage('add', { id: 'other', email: 'someone@example.com' }))).toContain('one person');
    await manage('add', { id: 'research' });
    expect(t.up.manageAsked.at(-1)?.job).toMatchObject({ op: 'agent.add', id: 'research', email: 'admin@example.com' });
    expect(accessSetup(viewAs(testHub()).ctx)['fixedOwner']).toBe(''); // the example setup publishes nothing
  });

  test("Manage agents is an admin's alone", async () => {
    expect((await get(t, '/api/manage', SARA)).status).toBe(403);
    expect((await post(t, '/api/manage/add', {}, SARA)).status).toBe(403);
    expect(t.up.manageAsked).toEqual([]);
  });

  test('stacks are read-only', () => {
    expect(t.hub.stacks.list()[0]?.id).toBe('agentlab-agent-admin');
    expect(() => t.hub.stacks.read('../../cluster.json')).toThrow();
  });
});
