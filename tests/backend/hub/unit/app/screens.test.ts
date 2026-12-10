// The hub's screens (hub/tests/test_hub.py Screens, and the screen tests in Access): the activity feed, agent states,
// live updates, the build, snoozes, Now, disk images and conversions, storage, secrets, needs and search.
import { beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diskOf, summarize } from '@agentlab/core/storage';
import { addT3 } from '#tests/backend/support/hub/t3db.ts';
import { agentState, containerNames, domainOf } from '#backend/src/utils/stacks.ts';
import { displaySettings } from '#backend/src/features/display/index.ts';
import { agent, agents, links, requestHost } from '#backend/src/features/agents/index.ts';
import { secretNeeds } from '#backend/src/features/inbox/index.ts';
import { notifications } from '#backend/src/features/push/index.ts';
import { secrets } from '#backend/src/features/secrets/index.ts';
import { activity, changes, nav, now, overview, search } from '#backend/src/features/overview/index.ts';
import { askedIn, companionPage, health, outcome } from '#backend/src/features/companions/utils/screens.ts';
import { manage } from '#backend/src/features/deploys/utils/page.ts';
import { config, configs, services } from '#backend/src/features/stacks/utils/screens.ts';
import { biggest, reconcile, storage } from '#backend/src/features/storage/utils/screens.ts';
import { cleanup } from '#backend/src/hub/screens/system.ts';
import { buildServer } from '#backend/src/hub/server.ts';
import type { AppLink } from '#backend/src/features/companions/utils/view.ts';
import { buildId } from '#backend/src/entry/hub/hub.ts';
import { screensOf } from '#backend/src/hub/upstream/changes.ts';
import { GB, OMAR } from '#tests/backend/support/hub/fixtures.ts';
import {
  get,
  post,
  proved,
  t3Db,
  t3Userdata,
  testHub,
  viewAs,
  type TestHub,
} from '#tests/backend/support/hub/harness.ts';

type Json = Record<string, unknown>;
const ADMIN = proved('admin@example.com');
const SARA = proved('sara@example.com');

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

const local = (): ReturnType<typeof viewAs> => viewAs(t);
const as = (email: string): ReturnType<typeof viewAs> => viewAs(t, email);

describe('home', () => {
  test('the activity page filters and pages the whole feed', async () => {
    const whole = (await activity(local(), 'all', 0)) as { counts: { all: number }; total: number };
    expect(whole.counts.all).toBe(whole.total);
    const system = ((await nav(local())) as { system: { path: string }[] }).system;
    expect(system.map((s) => s.path)).toContain('/activity'); // the System tab and search
    const deploys = ((await activity(local(), 'deploys', 0)) as { events: { title: string }[] }).events;
    expect(new Set(deploys.map((e) => e.title))).toEqual(new Set(['agentlab-core deployed', 'coolify.token changed']));
    const stored = ((await activity(local(), 'storage', 0)) as { events: { title: string }[] }).events;
    expect(stored[0]?.title).toBe('Nightly cleanup');
    const failed = ((await activity(local(), 'failed', 0)) as { events: { ok: unknown }[] }).events;
    expect(failed.every((e) => e.ok === false)).toBe(true);
    expect(((await activity(local(), 'all', 99)) as { page: number }).page).toBe(0); // past the end: the last page
    // not an admin: her companions' events only, none of the server's
    const hers = ((await activity(as('sara@example.com'), 'all', 0)) as { events: Json[] }).events;
    expect(hers.filter((e) => e['source'] === 'server')).toEqual([]);
  });

  test('one agent state: up and answering is online, up and silent is not', async () => {
    const row = (state: string, status: string) => ({
      name: 'agent-x',
      service: 'agent',
      stack: 'agentlab-agent-x',
      state,
      status,
      image: '',
      created: null,
    });
    const cases: [ReturnType<typeof row>[], boolean, string][] = [
      [[row('running', 'Up 2 hours (healthy)')], true, 'online'],
      [[row('running', 'Up 30 seconds (health: starting)')], false, 'starting'], // just (re)deployed
      [[row('restarting', 'Restarting (1) 2 seconds ago')], false, 'starting'],
      [[row('running', 'Up 2 hours (healthy)')], false, 'not answering'], // the container runs, the agent is silent
      [[row('exited', 'Exited (1) 5 minutes ago')], false, 'offline'],
      [[], false, 'offline'],
    ];
    for (const [items, answers, state] of cases)
      expect([state, agentState('x', items, answers)]).toEqual([state, state]);
    // every screen asks the same: the sidebar, the tile (which names it), the cards and Health
    t.up.down.add('lab');
    const menu = new Map(((await nav(local())) as { agents: Json[] }).agents.map((a) => [a['name'], a]));
    expect([menu.get('lab')?.['up'], menu.get('lab')?.['state']]).toEqual([true, 'not answering']);
    const home = (await overview(local())) as {
      tiles: { agents: { online: number; off: unknown } };
      stacks: { rows: Json[] };
    };
    expect([home.tiles.agents.online, home.tiles.agents.off]).toEqual([2, [{ name: 'lab', state: 'not answering' }]]);
    const states = new Map(home.stacks.rows.map((r) => [r['id'], r['state']]));
    expect(states.get('agentlab-agent-lab')).toBe('not answering');
    expect(states.get('agentlab-agent-sara')).toBe('online');
    const cards = new Map(((await agents(local())) as { agents: Json[] }).agents.map((a) => [a['name'], a['state']]));
    expect(cards.get('lab')).toBe('not answering');
  });

  test('live updates name only the screens that changed', async () => {
    const before = await changes(local());
    expect(Object.keys(before)).toContain('companion:scout');
    expect(await changes(local())).toEqual(before); // nothing moved: nothing to refetch
    Effect.runSync(t.hub.inbox.snooze('local', 'x', Date.now() + 60_000)); // Home changes, nothing else
    const after = await changes(local());
    expect(Object.keys(after).filter((k) => before[k] !== after[k])).toEqual(['overview']);
    // the stream: a retry hint, then a notice or a quiet line every few seconds, ending so the sign-in is re-checked
    const app = buildServer(t.hub, { eventsEvery: 50, eventsFor: 200 });
    const r = await app.inject({ method: 'GET', url: '/api/events', headers: { host: 'hub.example.com', ...ADMIN } });
    expect(r.headers['content-type']).toBe('text/event-stream');
    const first = `data: ${JSON.stringify({ changed: [], build: t.hub.build })}\n\n`;
    expect(r.body).toStartWith(`retry: 3000\n\n${first}: quiet\n\n`);
  });

  test("Docket's changes reach each tab as they come, a person's inbox only theirs", async () => {
    const app = buildServer(t.hub, { eventsEvery: 10_000, eventsFor: 300 });
    const tab = (who: Record<string, string>) =>
      app.inject({ method: 'GET', url: '/api/events', headers: { host: 'hub.example.com', ...who } });
    const streams = Promise.all([tab(SARA), tab(ADMIN)]);
    await Bun.sleep(100);
    t.hub.changes.tell({ upstream: 'docket', topic: 'issue', id: 'i1' });
    t.hub.changes.tell({ upstream: 'docket', topic: 'issue', id: 'i2' });
    t.hub.changes.tell({ upstream: 'docket', topic: 'inbox', id: 'Sara@example.com' });
    await Bun.sleep(50);
    t.hub.changes.tell({ upstream: 'docket', topic: '', id: '' }); // a reset: anything of Docket
    const [sara, admin] = (await streams).map((r) =>
      r.body
        .split('\n\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => (JSON.parse(l.slice(6)) as { changed: string[] }).changed)
        .filter((c) => c.length),
    );
    expect(sara).toEqual([['docket:issue', 'docket:inbox'], ['docket']]);
    expect(admin).toEqual([['docket:issue'], ['docket']]);
  });

  test('what a feed tells names screens, and an inbox is its person’s alone', () => {
    expect(screensOf({ upstream: 'docket', topic: 'run', id: 'r1' }, 'sara@example.com')).toEqual(['docket:run']);
    expect(screensOf({ upstream: 'docket', topic: 'inbox', id: 'omar@example.com' }, 'sara@example.com')).toEqual([]);
    expect(screensOf({ upstream: 'docket', topic: '', id: '' }, 'sara@example.com')).toEqual(['docket']);
  });

  test("the build comes from the app's index and goes out on every reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-static-'));
    expect(buildId(dir)).toBe(''); // no app built
    writeFileSync(join(dir, 'index.html'), '<head><meta name="hub-build" content="b1c2" /></head>');
    expect(buildId(dir)).toBe('b1c2');
    writeFileSync(join(dir, 'index.html'), '<head></head>'); // an older build without the tag: its hash
    expect(buildId(dir)).toMatch(/^[0-9a-f]{12}$/);
    t.hub.build = 'b1c2';
    expect((await get(t, '/api/nav', ADMIN)).headers['x-hub-build']).toBe('b1c2');
  });

  test("a snoozed inbox row is the person's own and comes back", async () => {
    const key = 'scout/item|t2|4';
    const attention = async (who: Record<string, string>): Promise<unknown> =>
      ((await get(t, '/api/nav', who)).json as { attention: number }).attention;
    const snoozed = async (who: Record<string, string>): Promise<Record<string, number>> =>
      ((await get(t, '/api/overview', who)).json as { snoozed: Record<string, number> }).snoozed;
    const waiting = await attention(ADMIN);
    const put = await post(t, '/api/inbox/snooze', { key, until: Date.now() / 1000 + 30 * 86400 }, ADMIN);
    expect((put.json as { message: string }).message).toBe('Put off for later.');
    expect((await snoozed(ADMIN))[key]).toBeLessThan(Date.now() / 1000 + 7 * 86400 + 5); // a week at most
    expect(await attention(ADMIN)).toBe(waiting); // put off, still waiting on them
    expect(await snoozed(SARA)).toEqual({}); // hers are her own
    const back = await post(t, '/api/inbox/snooze', { key, until: 0 }, ADMIN);
    expect((back.json as { message: string }).message).toBe('Back in your inbox.');
    expect(await snoozed(ADMIN)).toEqual({});
  });

  test('every screen renders', async () => {
    const v = local();
    const renders: Record<string, () => unknown> = {
      nav: () => nav(v),
      overview: () => overview(v),
      agents: () => agents(v),
      agent: () => agent(v, 'sara'),
      companion: () => companionPage(v, 'scout'),
      services: () => services(v),
      configs: () => configs(v),
      config: () => config(v, 'agentlab-core'),
      storage: () => storage(v),
      manage: () => manage(v),
      secrets: () => secrets(v),
      notifications: () => notifications(v),
      display: () => displaySettings(v.ctx),
      now: () => now(v),
    };
    for (const [name, render] of Object.entries(renders)) {
      expect([name, typeof JSON.stringify(await render())]).toEqual([name, 'string']);
    }
  });

  test('Now counts the chats and names them for their owner', async () => {
    const listed = ((await now(local())) as { agents: Json[] }).agents;
    const admin = listed.find((a) => a['name'] === 'admin') ?? {};
    // one owner chat (its two subagents fold into it) and one background review
    const counts = Object.fromEntries(['running', 'background', 'waiting', 'done', 'failed'].map((k) => [k, admin[k]]));
    expect(counts).toEqual({ running: 1, background: 1, waiting: 1, done: 2, failed: 1 });
    const titles = (admin['chats'] as { title: string }[]).map((c) => c.title);
    expect(titles).toContain('Migrate billing to the new API');
    expect(titles).toHaveLength(3); // the working chat, the review, and the one asking a question
  });

  test("Now shows only the viewer's own agents, even to an admin", async () => {
    const v = as('admin@example.com');
    expect(v.ctx.viewer.admin).toBe(true);
    expect(((await now(v)) as { agents: Json[] }).agents.map((a) => a['name'])).toEqual(['admin']);
  });

  test('search finds cases, people and pull requests of your own companions', () => {
    const found = (search(as('admin@example.com'), 'incident') as { results: Json[] }).results;
    expect(found).toContainEqual({
      kind: 'Case',
      label: 'Summarise the incident thread',
      hint: 'Sara · Scout',
      to: '/agents/admin/scout/cases/t2',
    });
    const v = as('admin@example.com');
    expect((search(v, 'sar') as { results: Json[] }).results.map((r) => r['kind'])).toContain('Person');
    expect((search(v, '#12') as { results: Json[] }).results.map((r) => r['to'])).toContain(
      '/agents/admin/scout/pulls?pr=12',
    );
    expect((search(v, 'i') as { results: Json[] }).results).toEqual([]); // one letter finds pages only
    expect((search(as('sara@example.com'), 'incident') as { results: Json[] }).results).toEqual([]); // scout is admin's
  });

  test("an agent's summary is kept, and dropped after a change", async () => {
    const first = await t.hub.agents.summary('lab');
    expect(first?.agent).toBe('lab');
    t.up.down.add('lab');
    expect(await t.hub.agents.summary('lab')).toEqual(first); // fresh: asked once
    t.hub.agents.forget('lab'); // what a POST to the agent does
    expect(await t.hub.agents.summary('lab')).toBeNull();
  });

  test("every call on an agent's Accounts app carries that agent's key, which its companions don't have", async () => {
    mkdirSync(join(t.env.secrets, 'accounts'), { recursive: true });
    writeFileSync(join(t.env.secrets, 'accounts', 'lab.key'), 'lab-key\n');
    await t.hub.agents.summary('lab');
    await t.hub.agents.jobs('lab');
    await t.hub.agents.get('admin', 'devices', {}).catch(() => null);
    expect(t.up.accountsKeys).toEqual([
      ['lab', 'lab-key'],
      ['lab', 'lab-key'],
      ['admin', ''], // none made for it yet: the agent refuses it
    ]);
  });

  test('a case says where they asked, from the link to their message', () => {
    const names = new Map([
      ['C0ASK', 'ask-tech'],
      ['G0OPS', 'ops'],
    ]);
    const link = (ch: string): string => `https://acme.slack.com/archives/${ch}/p1796209944606219`;
    for (const [ch, where] of [
      ['C0ASK', '#ask-tech'],
      ['G0OPS', '#ops'],
      ['C0GONE', 'a channel'],
      ['D0DM', 'a DM'],
    ] as const) {
      expect(askedIn(link(ch), names)).toBe(where);
    }
    // an errand's own thread is in your DM: its place is where they asked, never that DM
    expect(askedIn('slack', names)).toBe('');
    expect(askedIn('https://wa.me/123', names)).toBe('');
  });
});

describe('cleanup', () => {
  test("the admin's page: runs, the job under way, and others' worktrees only as status", async () => {
    const page = (await cleanup(as('admin@example.com'))) as Json & { runs: Json[] };
    expect(page).toMatchObject({ reported: true, pattern: '0 4,16 * * *', running: null, failed: null, preview: null });
    const [last] = page.runs as { items: { agent: string; name: string; why: string }[]; cleaned: number }[];
    expect(last?.cleaned).toBe(6);
    const trees = last?.items.filter((i) => i.name.includes('/') || i.name === 'a worktree');
    expect(trees?.map((i) => [i.agent, i.name])).toEqual([
      ['admin', 'agentlab/t3code-9f2c'], // their own
      ['sara', 'a worktree'],
    ]);
    // the schedule's next run is not one waiting its turn
    t.up.hostJobs = [
      {
        queue: 'host-chores',
        id: 'repeat:janitor:1',
        name: 'janitor',
        title: 'Cleanup (scheduled)',
        state: 'delayed',
        attempt: 0,
        attempts: 1,
        nextTryAt: Date.now() + 3_600_000,
        failedReason: null,
        progress: null,
        createdAt: Date.now(),
        finishedAt: null,
      },
    ];
    t.hub.host.forget();
    expect((await cleanup(as('admin@example.com')))['running']).toBeNull();
    t.up.hostJobs = [
      {
        queue: 'host-chores',
        id: 'j1',
        name: 'janitor-preview',
        title: 'Cleanup preview',
        state: 'active',
        attempt: 0,
        attempts: 1,
        nextTryAt: null,
        failedReason: null,
        progress: { step: "Checking sara's processes…" },
        createdAt: Date.now(),
        finishedAt: null,
      },
    ];
    t.hub.host.forget();
    expect((await cleanup(as('admin@example.com')))['running']).toMatchObject({
      preview: true,
      state: 'running',
      step: "Checking sara's processes…",
    });
    const navPaths = (who: string) =>
      nav(as(who)).then((n) => (n as { system: { path: string }[] }).system.map((s) => s.path));
    expect(await navPaths('admin@example.com')).toContain('/cleanup');
    expect(await navPaths('sara@example.com')).not.toContain('/cleanup');
  });

  test('run and preview ask the host; only admins may', async () => {
    expect((await get(t, '/api/cleanup', SARA)).status).toBe(403);
    expect((await post(t, '/api/cleanup/run', {}, SARA)).status).toBe(403);
    expect((await post(t, '/api/cleanup/preview', {}, ADMIN)).status).toBe(200);
    expect((await post(t, '/api/cleanup/run', {}, ADMIN)).status).toBe(200);
    expect(t.up.hostAsked.map((a) => [a.path, a.body])).toEqual([
      ['/api/host/cleanup/preview', {}],
      ['/api/host/schedules/run', { name: 'janitor' }],
    ]);
  });
});

describe('storage', () => {
  test("an unused disk image is an admin's to look into and remove", async () => {
    t.up.usage.images = [
      { person: 'sara-example-com', real: 20 * GB, size: 60 * GB, changed: 1, used: true },
      { person: 'alex-example-org', real: 9 * GB, size: 60 * GB, changed: 1, used: false },
    ];
    t.up.usage.at = Date.now() / 1000;
    const images = new Map(
      ((await storage(as('admin@example.com'))) as { images: Json[] }).images.map((i) => [i['person'], i]),
    );
    expect(images.get('alex-example-org')?.['peek']).toBeNull(); // not looked into yet
    const used = await post(t, '/api/storage/disk/sara-example-com/delete', {}, ADMIN);
    expect((used.json as { error: string }).error).toContain('in use by an agent');
    const unused = await post(t, '/api/storage/disk/alex-example-org/delete', {}, ADMIN);
    expect((unused.json as { message: string }).message).toContain('Deleting the disk');
    expect(t.up.manageAsked).toEqual([
      { by: 'admin@example.com', job: { op: 'disk.remove', disk: 'alex-example-org' } },
    ]);
    expect(((await storage(as('sara@example.com'))) as { images: unknown[] }).images).toEqual([]);
    expect((await post(t, '/api/storage/disk/alex-example-org/delete', {}, SARA)).status).toBe(403);
  });

  test('disk conversions show to admins all, and to a person their own', async () => {
    t.up.usage.converts = {
      'admin-example-com': {
        state: 'copying',
        at: 1,
        why: '',
        data: 27 * GB,
        copied: 11 * GB,
        rate: 50 << 20,
        eta: 360,
        passes: 1,
        fresh: true,
        started: 1,
        agents: ['admin'],
        owners: ['admin@example.com'],
        running: true,
      },
      'sara-example-com': {
        state: 'paused',
        at: 1,
        why: 'the copy ran too long',
        data: 0,
        started: 1,
        agents: ['sara', 'lab'],
        owners: ['sara@example.com'],
        running: false,
      },
    };
    t.up.usage.at = Date.now() / 1000;
    const admin = as('admin@example.com');
    const all = ((await storage(admin)) as { converts: Json[] }).converts;
    expect(all.map((c) => c['disk'])).toEqual(['admin-example-com', 'sara-example-com']);
    const home = ((await overview(admin)) as { converts: Json[] }).converts;
    expect(home.map((c) => c['disk'])).toEqual(['admin-example-com', 'sara-example-com']);
    expect('owners' in (all[0] ?? {})).toBe(false); // who else is on a disk stays on the host
    const sara = as('sara@example.com');
    const hers = ((await storage(sara)) as { converts: Json[] }).converts;
    expect(hers.map((c) => [c['disk'], c['state'], c['why']])).toEqual([
      ['sara-example-com', 'paused', 'the copy ran too long'],
    ]);
    expect(((await agent(sara, 'lab')) as { convert: Json }).convert['disk']).toBe('sara-example-com'); // its disk line
    expect((await post(t, '/api/storage/convert/sara-example-com/retry', {}, SARA)).status).toBe(403); // an admin's
    expect(((await agent(admin, 'admin')) as { convert: Json }).convert['copied']).toBe(11 * GB);
    expect((await post(t, '/api/storage/convert/sara-example-com/retry', {}, ADMIN)).status).toBe(200);
  });

  test("the disk budget is an admin's to see", async () => {
    t.up.usage.budget = summarize(100 * GB, { pool: 60 * GB, images: 11 * GB }, 1, diskOf(120 * GB, 40 * GB));
    const shown = ((await storage(as('admin@example.com'))) as { budget: { used: number; parts: Json[]; wsl: Json } })
      .budget;
    expect(shown.used).toBe(60 * GB); // the images are outside the pool
    expect(shown.parts.filter((p) => !p['inPool']).map((p) => p['key'])).toEqual(['images', 'logs']);
    expect(shown.wsl['free']).toBe(40 * GB);
    expect('budget' in (await storage(as('sara@example.com')))).toBe(false);
  });

  test('the WSL disk filling shows under Needs you, though the pool has room', async () => {
    t.up.usage.budget = summarize(100 * GB, { pool: 40 * GB }, 1, diskOf(120 * GB, 3 * GB));
    const needs = ((await overview(as('admin@example.com'))) as { needs: Json[] }).needs;
    const disk = needs.filter((n) => n['icon'] === 'disk').map((n) => [n['title'], n['tone']]);
    expect(disk).toContainEqual(['WSL disk 98% full', 'bad']);
    expect(disk.some(([title]) => String(title).startsWith('Disk budget'))).toBe(false);
  });

  test('past 80% of the budget, Needs you shows the budget, not the pool', async () => {
    t.up.usage.budget = summarize(100 * GB, { pool: 83 * GB }, 1);
    const needs = ((await overview(as('admin@example.com'))) as { needs: Json[] }).needs;
    const disk = needs.filter((n) => n['icon'] === 'disk').map((n) => [n['title'], n['detail'], n['tone']]);
    expect(disk).toContainEqual(['Disk budget 83% full', '83 GB of 100 GB used.', 'warn']);
    expect(disk.some(([title]) => String(title).startsWith('Agents pool'))).toBe(false);
    expect(disk.map(([title]) => title)).toContain("sara@example.com's disk 83% full"); // each person's disk stays
  });

  test("storage shows each person's disk, and a full one needs them", async () => {
    const people = new Map(((await storage(local())) as { people: Json[] }).people.map((p) => [p['email'], p]));
    expect(people.get('sara@example.com')?.['used']).toBe(50 * GB);
    expect(people.get('sara@example.com')?.['agents']).toEqual(['sara', 'lab']);
    const titles = ((await overview(local())) as { needs: Json[] }).needs.map((n) => n['title']);
    expect(titles).toContain("sara@example.com's disk 83% full");
  });

  test('storage names what fills a folder and explains the pool', () => {
    const rows = [
      { path: '', bytes: 30 * GB },
      { path: 'home/.local', bytes: 14 * GB },
      { path: 'home/.local/share', bytes: 13.5 * GB },
      { path: 'home/.local/share/docker', bytes: 13 * GB },
      { path: 'home/.local/share/docker/volumes', bytes: 5 * GB },
      { path: 'home/bugfix-work', bytes: 9 * GB },
      { path: 'workspace/app', bytes: 7 * GB },
    ];
    const top = biggest(rows);
    expect([top[0]?.['path'], top[0]?.['bytes']]).toEqual(['home/.local/share/docker', 13 * GB]);
    expect(String(top[0]?.['hint'])).toContain('Docker inside the agent');
    expect(String(top[1]?.['hint'])).toContain('scratch folder');
    expect(top[2]?.['hint']).toBe('A repository the agent works in');
    const items = [{ agent: 'a', path: '', bytes: 78 * GB }];
    const r = reconcile({ used: 84 * GB }, { units: { '/pool': 80 * GB }, items });
    expect([r?.['overhead'], r?.['since'], r?.['now']]).toEqual([2 * GB, 4 * GB, 84 * GB]);
    expect(reconcile({ used: 84 * GB }, { items })).toBeNull(); // a scan from before
  });
});

describe('services and secrets', () => {
  test('stacks group by agent', async () => {
    const c = t.hub.cluster();
    expect(domainOf(c, 'agentlab-agent-sara')).toEqual(['sara', 'agent']);
    expect(domainOf(c, 'agentlab-companion-scout')).toEqual(['admin', 'scout']);
    expect(domainOf(c, 'agentlab-agent-nobody')).toEqual([null, null]);
    const out = (await services(local())) as { domains: Json[]; other: Json[] };
    expect(out.domains.map((d) => d['profile'])).toEqual(['admin', 'sara', 'lab']);
    expect(out.other.map((s) => s['id'])).toEqual(['agentlab-core', 'media']);
    const names = containerNames(c, t.up.containers);
    expect(names.has('media-jellyfin-1')).toBe(true);
    expect(names.has('stray-1')).toBe(false);
    expect(t.hub.stacks.list().map((s) => s.id)).not.toContain('media');
  });

  test("the secrets map spells out companions and channels; a channel's are its person's alone", async () => {
    writeFileSync(join(t.env.secrets, 'companions/scout/work-tools.md'), 'Use the example tracker.\n');
    const named = async (v: ReturnType<typeof viewAs>) =>
      new Map(((await secrets(v)) as { items: Json[] }).items.map((s) => [s['name'], s]));
    const items = await named(local());
    expect(items.get('companions/scout/github-app-key.pem')?.['label']).toBe('Scout · App private key (.pem)');
    const notes = items.get('companions/scout/work-tools.md');
    expect(notes?.['label']).toBe('Scout · Your tools (optional)');
    expect(notes?.['effect']).toBe('On change: restarts companion-scout.');
    expect(items.get('unmapped-note.txt')?.['kinds']).toEqual(['unmapped']);
    const admins = await named(viewAs(t, 'admin@example.com'));
    expect(admins.get('channels/scout-slack/bot-token.txt')?.['label']).toBe('Bot token (xoxb-)');
    expect(admins.has('channels/helper-telegram/telegram-owner.txt')).toBe(false);
    const saras = await named(viewAs(t, 'sara@example.com'));
    expect(saras.get('channels/helper-telegram/telegram-owner.txt')?.['label']).toBe('You (Telegram user ID)');
    expect(saras.has('channels/scout-slack/bot-token.txt')).toBe(false);
    expect(items.has('channels/scout-slack/bot-token.txt')).toBe(false); // nobody signed in is nobody's person
  });

  test('secret names stay in their folders', () => {
    expect(t.hub.secrets.value('channels/scout-slack/owner.txt')).toBe('U0EXAMPLE\n');
    for (const name of [
      '../cluster.json',
      'companions/nobody/owner.txt',
      'channels/nobody/owner.txt',
      'companions/scout/../../x',
      'channels/scout-slack/../../x',
      '.versions/x',
      'a/b',
    ]) {
      expect(() => t.hub.secrets.value(name)).toThrow();
    }
  });

  test('published tools link straight to their ports', () => {
    const c = t.hub.cluster();
    const ported = {
      ...c,
      agents: c.agents.map((a) =>
        a.id === 'admin' ? { ...a, publish: { t3: 7101, terminal: 7104, files: 7105, browser: 7103 } } : a,
      ),
    };
    const host = requestHost('HomeBox.tail.ts.net:7190');
    const mine = links(ported, 'admin', host);
    expect(mine.chat).toBe('http://homebox.tail.ts.net:7101/');
    expect(mine.terminal).toBe('http://homebox.tail.ts.net:7104/_agentlab/terminal/');
    expect(mine.files).toBe('http://homebox.tail.ts.net:7105/_agentlab/files/');
    expect(mine.browser).toStartWith('http://homebox.tail.ts.net:7103/vnc.html');
    expect(mine.accounts).toBe('/agents/admin/accounts');
    expect(links(ported, 'sara', host).chat).toStartWith('https://agents.example.com/_agentlab/view/sara');
    for (const odd of ['[::1]:7190', 'a b', 'x/y']) expect([odd, requestHost(odd)]).toEqual([odd, '']);
  });
});

describe('agents', () => {
  test('agents come from the config', async () => {
    const menu = (await nav(local())) as { agents: { name: string; companions: { name: string }[] }[] };
    expect(menu.agents.map((a) => a.name)).toEqual(['admin', 'sara', 'lab']);
    expect(menu.agents[0]?.companions[0]?.name).toBe('scout');
  });

  test('links go through the view switch', async () => {
    const cards = ((await agents(local())) as { agents: { links: Record<string, string | null> }[] }).agents;
    const card = cards[0]?.links ?? {};
    // your own agent's chat, before any chat: its T3 signed in (t3open.ts), which goes through the gate here
    expect(card['chat']).toBe('/api/agents/admin/t3');
    expect(card['files']).toBe('https://agents.example.com/_agentlab/view/admin?next=/_agentlab/files/');
    expect(card['browser']).toContain('/_agentlab/view/admin?next=/_agentlab/accounts/browser');
    expect(cards[1]?.links['browser']).toBeNull();
  });

  test('Chat opens the T3 app at your newest chat once paired', async () => {
    writeFileSync(join(t3Userdata(t, 'admin'), 'environment-id'), 'env-1');
    const card = ((await agents(local())) as { agents: { links: { chat: string } }[] }).agents[0];
    expect(card?.links.chat).toStartWith('t3code://threads/env-1/');
    expect(((await now(local())) as { agents: { chat: string }[] }).agents[0]?.chat ?? '').toStartWith(
      't3code://threads/env-1/',
    );
  });

  test('Now names the running chats, each with its link, for the agent’s owner alone', async () => {
    writeFileSync(join(t3Userdata(t, 'sara'), 'environment-id'), 'env-2');
    addT3(t3Db(t, 'sara'), {
      projects: [{ projectId: 'p', title: 'web' }],
      threads: [{ threadId: 'c1', projectId: 'p', title: 'Fix the login', payload: {} }],
      runs: [
        { runId: 'r1', threadId: 'c1', status: 'running', requestedAt: new Date(Date.now() - 60_000).toISOString() },
      ],
    });
    interface Board {
      agents: { name: string; chats: { title: string; link: string; since: number }[] }[];
    }
    const board = async (email: string) => (await now(viewAs(t, email))) as unknown as Board;
    const hers = (await board('sara@example.com')).agents.find((a) => a.name === 'sara');
    expect(hers?.chats[0]).toMatchObject({ title: 'Fix the login', link: 't3code://threads/env-2/c1' }); // newest first
    // an admin sees status only: not her agent in Now, nor what its chats are
    expect(JSON.stringify(await board('admin@example.com'))).not.toContain('Fix the login');
    expect((await board('admin@example.com')).agents.map((a) => a.name)).not.toContain('sara');
  });

  test('a T3 update stuck for hours is flagged', async () => {
    const needs = new Map(((await overview(local())) as { needs: Json[] }).needs.map((n) => [String(n['title']), n]));
    const stuck = needs.get('lab: T3 0.1.10 is waiting to start');
    expect(stuck?.['tone']).toBe('warn');
    expect(String(stuck?.['detail'])).toContain('still runs 0.1.9 after 7 h');
    expect([...needs.keys()].filter((k) => /^(admin|sara):/.test(k) && k.includes('T3 '))).toEqual([]);
  });
});

describe('needs', () => {
  test('an update held back says its first error and when it is tried again, and opens with its log', async () => {
    t.up.hostHeld = [
      {
        name: 'npm:oxlint-tsgolint',
        version: '7.0.2009',
        check: 'verify',
        at: Date.now() - 3_600_000,
        rolledBack: false,
        error: 'Lint failed: apps/x.test.ts:12 void operator is useless here (no-meaningless-void-operator)',
        log: 'x typescript(no-meaningless-void-operator): void operator is useless here',
        retryAt: Date.now() + 14 * 3_600_000,
      },
    ];
    const needs = ((await overview(local())) as { needs: Json[] }).needs;
    const held = needs.find((n) => n['title'] === 'Update held back: oxlint-tsgolint 7.0.2009');
    expect(held?.['detail']).toBe(
      'Not taken. Lint failed: apps/x.test.ts:12 void operator is useless here (no-meaningless-void-operator). ' +
        'Tried again at the next dependency run (in 14 hours) once agentlab is updated or a newer version is out.',
    );
    expect(held?.['to']).toBe('/jobs?held=npm%3Aoxlint-tsgolint');
  });

  test('a failed ask offers Retry and Dismiss, and Dismiss clears the alert', async () => {
    const view = {
      queue: 'asks',
      id: 'ask-1',
      name: 'ask',
      title: 'Stop a task',
      state: 'failed' as const,
      attempt: 1,
      attempts: 1,
      nextTryAt: null,
      failedReason: 'internal error',
      progress: null,
      createdAt: Date.now() - 60_000,
      finishedAt: Date.now() - 30_000,
    };
    t.background.failed['scout'] = [view];
    const alert = async (): Promise<Json | undefined> =>
      ((await overview(local())) as { needs: Json[] }).needs.find(
        (n) => n['title'] === 'Stop a task did not go through',
      );
    const actions = ((await alert())?.['actions'] ?? []) as { label: string; url: string; body: unknown }[];
    const buttons = actions.map((a) => [a.label, a.url, a.body]);
    expect(buttons).toEqual([
      ['Retry', '/api/companions/scout/asks/retry', { id: 'ask-1' }],
      ['Dismiss', '/api/companions/scout/asks/dismiss', { id: 'ask-1' }],
    ]);
    expect((await post(t, '/api/companions/scout/asks/dismiss', { id: 'ask-1' })).status).toBe(200);
    expect(await alert()).toBeUndefined();
  });

  test('the dependency job’s holds and its last run’s flakes share one calm card; a rolled-back update keeps its own', async () => {
    const at = Date.now() - 3_600_000;
    const hold = { check: 'test', at, rolledBack: false, retryAt: Date.now() + 14 * 3_600_000 };
    t.up.hostHeld = [
      { ...hold, name: 'npm:zod', version: '4.7.0', error: 'A test failed: zod broke the queue tests' },
      { ...hold, name: 'image:gowa', version: 'ghcr.io/x/gowa:v9.12.0', error: 'A test failed: the render.' },
      { ...hold, name: 'image:traefik', version: 'traefik:v3.4.0', check: 'healthy', rolledBack: true, retryAt: null },
    ];
    t.up.hostRun = {
      at,
      state: 'done',
      upgraded: [{ name: 'bark', to: 'finab/bark-server:v2.4.0' }],
      flakes: [
        { job: 'tests (apps/hub)', kind: 'base' },
        { job: 'tests (tests/agentctl/agents)', kind: 'base' },
        { job: 'tests (tests/agentctl/app)', kind: 'base' },
        { job: 'tests (tests/platform/files)', kind: 'base' },
      ],
    };
    const needs = ((await overview(local())) as { needs: Json[] }).needs.filter((n) =>
      /^(Dependencies|Update held back)/.test(String(n['title'])),
    );
    expect(needs.map((n) => [n['title'], n['tone']])).toEqual([
      ['Update held back: traefik v3.4.0', 'warn'],
      ['Dependencies: 2 updates held back, 4 flaky checks to fix', 'info'],
    ]);
    expect(needs[1]?.['detail']).toBe(
      'zod 4.7.0: A test failed: zod broke the queue tests. gowa v9.12.0: A test failed: the render. ' +
        'Tried again at the next dependency run (in 14 hours) once agentlab is updated or a newer version is out. ' +
        "Tested on this machine. Not the upgrades' fault, so they were taken; fix these: 4 checks fail on this " +
        'machine without the upgrade too: tests (apps/hub); tests (tests/agentctl/{agents, app}); tests (tests/platform/files).',
    );
    expect(needs[1]?.['to']).toBe('/jobs');
    t.up.hostHeld = [];
    t.up.hostRun = null;
  });

  test("an agent's code index is one calm item for its owner, opening Sign-ins, and never a failed job", async () => {
    const titles = async (email: string): Promise<Json[]> =>
      ((await overview(as(email))) as { needs: Json[] }).needs.filter((n) =>
        /code index|not indexed|for code search/i.test(String(n['title'])),
      );
    t.up.codeIndexTrouble(); // agents report none by default (golden.test.ts): no item then
    const admin = await titles('admin@example.com');
    expect(admin.map((n) => [n['title'], n['tone'], n['count'], n['to']])).toEqual([
      ['admin: code index paused', 'warn', 0, '/agents/admin/accounts'],
    ]);
    expect(admin[0]?.['detail']).toBe('the code index is missing; agentctl update reinstalls it');
    const sara = await titles('sara@example.com');
    // one per agent of hers, never admin's
    expect(sara.map((n) => String(n['title'])).toSorted((a, b) => a.localeCompare(b))).toEqual([
      'lab: 1 project not indexed',
      'sara: 1 project not indexed',
    ]);
    expect(sara[0]?.['detail']).toBe('Open Sign-ins to see which and why');
  });

  test('one needs-you number is the sum of the counted items', async () => {
    const needs = ((await overview(local())) as { needs: Json[] }).needs;
    const asking = needs.find((n) => n['title'] === 'admin: 1 chat asking you');
    expect([asking?.['count'], asking?.['icon']]).toEqual([1, 'chat']);
    const menu = (await nav(local())) as { attention: number; agents: { companions: Json[] }[] };
    expect(menu.attention).toBe(needs.reduce((a, n) => a + Number(n['count']), 0));
    const scout = menu.agents.flatMap((a) => a.companions).find((c) => c['name'] === 'scout');
    expect(companionPage(local(), 'scout')['needsYou']).toBe(scout?.['waiting']);
  });

  test('the inbox has each decision under the item it counts in, for its owner only', async () => {
    const scouts = async (email: string): Promise<Json[]> =>
      ((await overview(as(email))) as { needs: Json[] }).needs.filter(
        (n) => (n['companion'] as Json | null)?.['name'] === 'scout',
      );
    // Omar's request counts in the loose item; Sara's post is shown before its task is marked waiting, uncounted
    const mine = await scouts('admin@example.com');
    const rows: Record<string, unknown[]> = {};
    const faces: Record<string, unknown> = {};
    for (const n of mine) {
      for (const d of (n['decisions'] as Json[] | undefined) ?? []) {
        rows[String(d['id'])] = [n['count'], n['to'], d['who']];
        faces[String(d['who'])] = d['avatar']; // the asker's picture from the companion's people
      }
    }
    expect(rows).toEqual({
      'item|t2|4': [0, '/agents/admin/scout#work', 'Sara'],
      'ask|C0REQ:7.1': [1, '/agents/admin/scout#work', 'Omar'],
    });
    expect(faces).toEqual({ Sara: '', Omar: OMAR });
    const task = mine.find((n) => String(n['title']).endsWith('Draft the release notes'));
    expect([task?.['count'], task?.['to'], (task?.['companion'] as Json | undefined)?.['app']]).toEqual([
      1,
      '/agents/admin/scout#work',
      'slack',
    ]);
    // sara's own view: scout is not hers, so none of its decisions
    expect((await scouts('sara@example.com')).filter((n) => 'decisions' in n)).toEqual([]);
  });

  test('a secret waiting for its container to start is pending, not a problem', async () => {
    const added = 'companions/basil/agent-key.txt added';
    const at = Date.now() / 1000;
    const snapshot = async (events: Json[], status: string) => {
      const base = await t.hub.host.snapshot();
      const row = { name: 'companion-k3fq', service: 'companion', stack: 'agentlab-companion-basil', state: 'running' };
      return {
        ...base,
        events: events as never,
        containers: { at: Date.now() / 1000, items: [{ ...row, status, image: '', created: null }], stacks: [] },
      };
    };
    // the watcher's words before and after it called this pending
    for (const e of [
      { detail: '✓ installed for the agent (bridge-key) · ✗ no running agentlab-companion-basil', ok: false },
      { detail: '✓ installed for the agent (bridge-key) · ✓ applies when agentlab-companion-basil starts', ok: true },
    ]) {
      expect([...secretNeeds(await snapshot([{ at, kind: 'secret', title: added, ...e }], 'Up 2 hours'))]).toEqual([]);
    }
    const failed = {
      at: at - 60,
      kind: 'secret',
      title: added,
      detail: '✓ installed for the agent (bridge-key) · ✗ restarting agentlab-companion-basil failed: Error',
      ok: false,
    };
    // running since before the change: it has not read it
    const found = [...secretNeeds(await snapshot([failed], 'Up 2 hours (healthy)'))];
    expect(found).toHaveLength(1);
    expect([...secretNeeds(await snapshot([failed], 'Up 5 seconds'))]).toEqual([]); // started since: it read it then
    const token = {
      at,
      kind: 'secret',
      title: 'companions/basil/bot-token.txt changed',
      detail: '✓ restarted agentlab-companion-basil', // a later change's restart loaded it too
      ok: true,
    };
    expect([...secretNeeds(await snapshot([token, failed], 'Up 2 hours'))]).toEqual([]);
    const item = (found[0] as unknown as [unknown, Json])[1];
    expect(item['title']).toBe('Secret not applied: companions/basil/agent-key.txt');
    expect(String(item['detail'])).toStartWith('restarting agentlab-companion-basil failed: Error. Restart its');
  });

  test('a companion not set up', async () => {
    expect(companionPage(local(), 'helper')['state']).toBe('unconfigured');
    const needs = new Map(((await overview(local())) as { needs: Json[] }).needs.map((n) => [n['title'], n]));
    const helper = needs.get('Helper is not set up yet');
    expect(helper?.['tone']).toBe('info');
    expect(String(helper?.['detail'])).toContain('Its Telegram bot or secrets are missing');
  });

  test('Health names the app that is down, not its home app', () => {
    const app = (name: string, state: AppLink['state']): Pick<AppLink, 'name' | 'state'> => ({ name, state });
    const h = health({ connected: false, workspace: 'https://acme.slack.com' }, [
      app('Slack', 'live'),
      app('WhatsApp', 'down'),
    ]);
    expect([h['connected'], h['down']]).toEqual([false, ['WhatsApp']]);
  });

  test('a review paused by a usage limit counts as in review', () => {
    expect(outcome({ review: { status: 'paused', resumes_at: 1794783000, counts: null } })).toBe('reviewing');
    expect(outcome({ review: { status: 'failed' } })).toBe('failed');
  });

  test("Home sums up each companion's reviews", async () => {
    const reviews = ((await overview(local())) as { reviews: Json[] }).reviews;
    expect(reviews).toHaveLength(1);
    const r = reviews[0] ?? {};
    expect(r['name']).toBe('scout');
    expect(r['counts']).toEqual({ findings: 1, reviewing: 2, blocking: 1 });
    expect(r['batch']).toEqual({ of: 3, done: 1, now: { number: 13, title: 'Fix the date picker on Safari' } });
  });
});
