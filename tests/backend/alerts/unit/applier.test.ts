// Alerts before things die: each incident's machine alerts once and notes its recovery; the sensors read memory,
// autoheal's restarts, the containers and the watchdog's log.
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AlertNotice, Container, Usage } from '@agentlab/core/host';
import { HOST_AGENT_ADDRESS } from '@agentlab/platform/cluster';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { type Budget, type Disk, diskOf, levelOf, worst } from '@agentlab/core/storage';
import { Effect } from 'effect';
import { AlertsApplierService } from '#backend/src/features/alerts/applier.service.ts';
import { AlertsFilesService } from '#backend/src/features/alerts/files.service.ts';
import * as alerts from '#backend/src/features/alerts/utils/alerts.ts';
import { saveUsage } from '#backend/src/features/storage/index.ts';
import { StacksInventoryService } from '#backend/src/features/stacks/inventory.service.ts';
import type { Host } from '#backend/src/core/host-context.ts';
import { fresh, step, type AlertEvent, type AlertState, type Persisted } from '#backend/src/features/alerts/machine.ts';
import { accountsAnswer, container, fakeHost, type Fake } from '#tests/backend/support/host/helpers.ts';

const T0 = 1_800_000_000_000; // epoch ms
const NO_MEMORY: alerts.MemoryFiles = { pressure: '/none', meminfo: '/none', cgroup: '/none' };
// One look of the host's checks, over the memory files given.
const check = (host: Host, files: alerts.MemoryFiles, at: number): Promise<AlertNotice[]> =>
  Effect.runPromise(
    AlertsApplierService.make(host, AlertsFilesService.make(files), StacksInventoryService.make()).look(at),
  );
const load = (host: Host): alerts.AlertsFile => alerts.loadFile(host.store.load('alerts.json'));
const FILES_ID = 'ab12cd34ef56ab12cd34ef56';
const MI = 2 ** 20;

interface Group {
  some: number;
  full?: number;
  current?: number;
  max?: number;
  high?: number;
}

// A /proc and a cgroup tree under the fake host's data: the host's PSI and available memory, and each cgroup's.
function memoryOn(
  fake: Fake,
  host: { some: number; full?: number; availablePct: number },
  groups: Record<string, Group>,
) {
  const root = join(fake.host.paths.data, 'mem');
  const files = { pressure: join(root, 'pressure'), meminfo: join(root, 'meminfo'), cgroup: join(root, 'cgroup') };
  mkdirSync(files.cgroup, { recursive: true });
  const psi = (some: number, full = 0): string =>
    `some avg10=${some.toFixed(2)} avg60=0 avg300=0 total=1\nfull avg10=${full.toFixed(2)} avg60=0 avg300=0 total=1\n`;
  writeFileSync(files.pressure, psi(host.some, host.full));
  writeFileSync(files.meminfo, `MemTotal: 32000000 kB\nMemAvailable: ${host.availablePct * 320000} kB\n`);
  for (const [path, g] of Object.entries(groups)) {
    const dir = join(files.cgroup, path);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'memory.pressure'), psi(g.some, g.full));
    writeFileSync(join(dir, 'memory.current'), `${g.current ?? 10 * MI}\n`);
    writeFileSync(join(dir, 'memory.max'), `${g.max ?? 'max'}\n`);
    writeFileSync(join(dir, 'memory.high'), `${g.high ?? 'max'}\n`);
  }
  fake.answer = (cmd) =>
    cmd.includes('{{.Name}}') && cmd.includes(FILES_ID)
      ? { code: 0, out: '/files-sara\n' }
      : cmd.includes('{{json .Config.Labels}}') && cmd.includes('files-sara')
        ? { code: 0, out: JSON.stringify({ 'com.docker.compose.service': 'files' }) }
        : { code: 1, out: '' };
  fake.host.store.dump('containers.json', {
    at: 0,
    items: [container({ name: 'files-sara', service: 'files', stack: 'agentlab-agent-sara', state: 'running' })],
    stacks: [],
  });
  return files;
}

// The File Browser at its own 256 MB limit, stalling against it; the rest of the host barely.
const CAPPED_FILES: Record<string, Group> = {
  [`system.slice/docker-${FILES_ID}.scope`]: { some: 3.03, full: 3, current: 268374016, max: 256 * MI },
  'system.slice/ssh.service': { some: 0.2 },
  'agentlab.slice/agentlab-host-agent.service': { some: 0 },
};

function run(kind: Parameters<typeof fresh>[0], events: [AlertEvent['type'], number][]): string[] {
  let at: Persisted = fresh(kind);
  const out: string[] = [];
  for (const [type, t] of events) {
    const { to, notice } = step(at, { type, at: t * SECOND_MS }); // the tables below count seconds
    at = to;
    out.push(notice ? `${to.value}:${notice}` : to.value);
  }
  return out;
}

describe('the alert machine', () => {
  test('memory: a brief spike never alerts; held two minutes it alerts once; five good minutes recover it', () => {
    expect(
      run('memory', [
        ['bad', 0],
        ['good', 15],
      ]),
    ).toEqual(['pressure', 'ok']);
    expect(
      run('memory', [
        ['bad', 0],
        ['bad', 60],
        ['bad', 120],
        ['bad', 135],
        ['good', 150],
        ['bad', 165],
        ['good', 180],
        ['good', 300],
        ['good', 480],
        ['good', 495],
      ]),
    ).toEqual([
      'pressure',
      'pressure',
      'alerted:alert',
      'alerted',
      'clearing',
      'alerted',
      'clearing',
      'clearing',
      'recovered:recover',
      'ok',
    ]);
  });

  test('a fire alerts at once, and again only after it recovered', () => {
    expect(
      run('autoheal', [
        ['fire', 0],
        ['fire', 30],
        ['good', 60],
        ['good', 200],
        ['fire', 215],
      ]),
    ).toEqual(['alerted:alert', 'alerted', 'clearing', 'recovered:recover', 'alerted:alert']);
  });

  test('a stored state it does not know throws', () => {
    const bogus = { ...fresh('memory'), value: 'exploded' as AlertState };
    expect(() => step(bogus, { type: 'bad', at: 0 })).toThrow();
  });
});

describe('what an alert calls a container', () => {
  const { cfg } = fakeHost();
  const name = (container: string, seen: alerts.Seen): string => alerts.whoIs(cfg, container, seen).name;
  const coolify = (resource: string, service: string): Record<string, string> => ({
    'coolify.resourceName': resource,
    'coolify.type': 'service',
    'coolify.serviceName': service,
    'com.docker.compose.service': service,
  });

  test('an agent, its other services, and whether a restart touches chats', () => {
    expect(alerts.whoIs(cfg, 'agent-a1', { stack: 'agentlab-agent-sara', service: 'agent' })).toEqual({
      name: 'sara (agent)',
      agent: true,
    });
    expect(alerts.whoIs(cfg, 'files-a1', { stack: 'agentlab-agent-sara', service: 'files' })).toEqual({
      name: "sara's File Browser",
      agent: false,
    });
  });

  test('a companion by its display name, from its row or its labels alone', () => {
    expect(name('companion-c1', { stack: 'agentlab-companion-helper', service: 'companion' })).toBe(
      'Helper (companion)',
    );
    expect(name('companion-c2', { labels: coolify('agentlab-companion-boss-bot', 'companion') })).toBe(
      'Boss (companion)',
    );
    expect(name('queue-c1', { labels: coolify('agentlab-companion-helper', 'queue') })).toBe("Helper's queue");
  });

  test("agentlab's own services", () => {
    for (const s of ['hub', 'gate', 'edge']) {
      expect(name(`${s}-k1`, { stack: 'agentlab-core', service: s })).toBe(s.charAt(0).toUpperCase() + s.slice(1));
    }
    expect(name('queue-k1', { stack: 'agentlab-core', service: 'queue' })).toBe("Core's queue");
    expect(name('docket-d1', { stack: 'agentlab-docket', service: 'docket' })).toBe('Docket');
    expect(name('queue-d1', { stack: 'agentlab-docket', service: 'queue' })).toBe("Docket's queue");
    expect(name('channels-h1', { stack: 'agentlab-channels-sara-example-com', service: 'channels' })).toBe('Channels');
    expect(name('queue-h1', { stack: 'agentlab-channels-sara-example-com', service: 'queue' })).toBe("Channels' queue");
    expect(name('coolify', { stack: 'coolify', service: 'coolify' })).toBe('Coolify');
  });

  test('a Coolify app by its name there, a shown stack without labels by its service', () => {
    expect(name('sonarr-m1', { stack: 'media', service: 'sonarr', labels: coolify('arr', 'sonarr') })).toBe('Sonarr');
    expect(name('web-m2', { labels: { 'coolify.type': 'application', 'coolify.resourceName': 'jellyfin' } })).toBe(
      'Jellyfin',
    );
    expect(name('radarr-m3', { stack: 'media', service: 'radarr' })).toBe('Radarr');
  });

  test("a check's container and an unlabeled one are not agentlab's", () => {
    const check = { 'agentlab.check': '1', 'com.docker.compose.service': 'web' };
    expect(alerts.whoIs(cfg, 'web-check', { labels: check }).foreign).toBe(true);
    expect(alerts.whoIs(cfg, 'recursing_jones', { labels: {} }).foreign).toBe(true);
    expect(alerts.whoIs(cfg, 'agent-a1', { stack: 'agentlab-agent-sara', service: 'agent' }).foreign).toBeUndefined();
    expect(alerts.whoIs(cfg, 'radarr-m3', { stack: 'media', service: 'radarr' }).foreign).toBeUndefined();
  });

  test('anything else keeps its container name', () => {
    expect(name('mystery-1', {})).toBe('mystery-1');
    expect(name('mystery-2', { stack: '', service: 'mystery-2', labels: { 'com.docker.compose.service': 'x' } })).toBe(
      'mystery-2',
    );
  });
});

describe('sensors', () => {
  test('memory from PSI and meminfo', async () => {
    const { host } = fakeHost();
    const dir = join(host.paths.data, 'proc');
    mkdirSync(dir, { recursive: true });
    const files = { pressure: join(dir, 'pressure'), meminfo: join(dir, 'meminfo'), cgroup: '/none' };
    writeFileSync(
      files.pressure,
      'some avg10=31.50 avg60=10.00 avg300=2.00 total=1\nfull avg10=1.00 avg60=0 avg300=0 total=1\n',
    );
    writeFileSync(files.meminfo, 'MemTotal:       16000000 kB\nMemFree: 1 kB\nMemAvailable:    4000000 kB\n');
    const s = await Effect.runPromise(AlertsFilesService.make(files).memory);
    expect(s).toEqual({ some: 31.5, full: 1, available: 4_096_000_000, total: 16_384_000_000 });
    if (!s) throw new Error('no sample');
    expect(alerts.memoryReading(s).event).toBe('bad');
    expect(alerts.memoryReading({ ...s, some: 0 }).event).toBe('good');
    expect(alerts.memoryReading({ ...s, some: 0, available: s.total * 0.05 }).event).toBe('bad');
    expect(alerts.memoryReading(s, { explained: true, top: [] }).event).toBe('good');
    expect(alerts.memoryReading(s).alert.body).toBe(
      '25% available (3.8 GB of 15.3 GB), stalled 32% of the last 10 s for two minutes. ' +
        'earlyoom stops the largest runaway if free memory falls to 8%.',
    );
  });

  test('an agent and the group above it at their limits are one unpushed incident, the agent’s', async () => {
    const fake = fakeHost();
    const AGENT_ID = 'aaaa1111aaaa1111aaaa1111';
    const full = (current: number): Group => ({ some: 6, current, max: current });
    const files = memoryOn(
      fake,
      { some: 25, full: 6, availablePct: 82 },
      {
        'agentlab.slice': { some: 0, current: 8000 * MI, max: 8000 * MI },
        [`agentlab.slice/docker-${AGENT_ID}.scope`]: full(4000 * MI),
        // split in two by the memory guard: still the one container, by its name
        [`agentlab.slice/docker-${AGENT_ID}.scope/agentlab-keep`]: { some: 6 },
        [`agentlab.slice/docker-${AGENT_ID}.scope/agentlab-jobs`]: { some: 9 },
        'agentlab.slice/other.service': { some: 6 },
      },
    );
    const own = fake.answer;
    fake.answer = (cmd, opts) => {
      if (cmd.includes('{{.Name}}') && cmd.includes(AGENT_ID)) return { code: 0, out: '/agent-a1\n' };
      return own(cmd, opts);
    };
    fake.host.store.dump('containers.json', {
      at: 0,
      items: [container({ name: 'agent-a1', service: 'agent', stack: 'agentlab-agent-sara', state: 'running' })],
      stacks: [],
    });
    await check(fake.host, files, T0);
    const notices = await check(fake.host, files, T0 + 130 * SECOND_MS);
    expect(notices.map((n) => [n.key, n.silent])).toEqual([['memory:agent-a1', true]]);

    writeFileSync(join(files.cgroup, `agentlab.slice/docker-${AGENT_ID}.scope/memory.max`), 'max\n');
    await check(fake.host, files, T0 + 145 * SECOND_MS);
    const group = await check(fake.host, files, T0 + 280 * SECOND_MS);
    expect(group.map((n) => [n.key, n.silent])).toEqual([['memory:agentlab', true]]); // no agent under it is at its own
  });

  test('a container stalling at its own limit: one unpushed notice, no host alert, no recovery note', async () => {
    const fake = fakeHost();
    const files = memoryOn(fake, { some: 25, full: 6, availablePct: 82 }, CAPPED_FILES);
    const t = T0;
    expect(await check(fake.host, files, t)).toEqual([]);
    const notices = await check(fake.host, files, t + 130 * SECOND_MS);
    expect(notices.map((n) => [n.key, n.phase, n.title, n.body, n.quiet])).toEqual([
      [
        'memory:files-sara',
        'alert',
        "sara's File Browser is at its 256 MB memory limit",
        'It slows down while it frees memory, but nothing else is affected.',
        true,
      ],
    ]);
    expect(await check(fake.host, files, t + 145 * SECOND_MS)).toEqual([]); // the same episode
    expect(load(fake.host).machines['memory']).toBeUndefined();
    writeFileSync(
      files.pressure,
      'some avg10=0.00 avg60=0 avg300=0 total=1\nfull avg10=0.00 avg60=0 avg300=0 total=1\n',
    );
    await check(fake.host, files, t + 160 * SECOND_MS);
    expect(await check(fake.host, files, t + 500 * SECOND_MS)).toEqual([]); // recovered, quietly
    await check(fake.host, files, t + 515 * SECOND_MS);
    expect(load(fake.host).machines).toEqual({});
    expect(load(fake.host).names).toEqual({});
  });

  test("a check's container, a throwaway docker run and one already gone never get a memory-limit alert", async () => {
    const fake = fakeHost();
    const CHECK_ID = 'c0ffee00c0ffee00c0ffee00';
    const THROWAWAY_ID = 'bada55bada55bada55bada55';
    const GONE_ID = 'deadbeefdeadbeefdeadbeef';
    const atLimit = (): Group => ({ some: 3, current: 3 * 1024 * MI, max: 3 * 1024 * MI });
    const files = memoryOn(
      fake,
      { some: 25, full: 6, availablePct: 82 },
      {
        ...CAPPED_FILES,
        [`system.slice/docker-${CHECK_ID}.scope`]: atLimit(),
        [`system.slice/docker-${THROWAWAY_ID}.scope`]: atLimit(),
        [`system.slice/docker-${GONE_ID}.scope`]: atLimit(),
      },
    );
    const own = fake.answer;
    fake.answer = (cmd, opts) => {
      if (cmd.includes('{{.Name}}') && cmd.includes(CHECK_ID)) return { code: 0, out: '/web-check\n' };
      if (cmd.includes('{{.Name}}') && cmd.includes(THROWAWAY_ID)) return { code: 0, out: '/recursing_jones\n' };
      if (cmd.includes('{{json .Config.Labels}}') && cmd.includes('web-check')) {
        return { code: 0, out: JSON.stringify({ 'agentlab.check': '1', 'com.docker.compose.service': 'web' }) };
      }
      if (cmd.includes('{{json .Config.Labels}}') && cmd.includes('recursing_jones')) return { code: 0, out: 'null' };
      return own(cmd, opts);
    };
    const t = T0;
    await check(fake.host, files, t);
    const notices = await check(fake.host, files, t + 130 * SECOND_MS);
    expect(notices.map((n) => n.key)).toEqual(['memory:files-sara']); // agentlab's own container still alerts
  });

  test('real pressure with little memory available: the host alert, time-sensitive, naming who stalls', async () => {
    const fake = fakeHost();
    const files = memoryOn(fake, { some: 25, full: 6, availablePct: 4 }, CAPPED_FILES);
    const t = T0;
    await check(fake.host, files, t);
    const notices = await check(fake.host, files, t + 130 * SECOND_MS);
    const host = notices.find((n) => n.key === 'memory');
    expect(host?.quiet).toBeUndefined();
    expect(host?.title).toBe('Memory pressure high');
    expect(host?.body).toBe(
      '4% available (1.2 GB of 30.5 GB), stalled 25% of the last 10 s for two minutes. ' +
        "Most stalled: sara's File Browser (3%). earlyoom stops the largest runaway if free memory falls to 8%.",
    );
  });

  test('pressure the capped containers do not explain: the host alert', async () => {
    const fake = fakeHost();
    const files = memoryOn(
      fake,
      { some: 30, availablePct: 40 },
      {
        ...CAPPED_FILES,
        'system.slice/postgres.service': { some: 18 },
        'user.slice/user-1000.slice/session-1.scope': { some: 9 },
      },
    );
    const t = T0;
    await check(fake.host, files, t);
    const notices = await check(fake.host, files, t + 130 * SECOND_MS);
    expect(notices.map((n) => [n.key, n.quiet ?? false])).toEqual([
      ['memory', false],
      ['memory:files-sara', true],
    ]);
    expect(notices[0]?.body).toContain("Most stalled: postgres (18%), session-1 (9%), sara's File Browser (3%).");
  });

  test('stalls only count against a limit when the cgroup or a parent is at it', async () => {
    const fake = fakeHost();
    const files = memoryOn(
      fake,
      { some: 25, availablePct: 50 },
      {
        'agentlab.slice/a.service': { some: 4, current: 100 * MI, high: 90 * MI }, // above memory.high
        'system.slice/b.service': { some: 4, current: 200 * MI, max: 256 * MI }, // 78% of its max
      },
    );
    const read = await Effect.runPromise(AlertsFilesService.make(files).stalls);
    const stalls = read.sort((a, b) => a.path.localeCompare(b.path));
    expect(stalls.map((s) => [s.path, s.cap?.limit ?? null])).toEqual([
      ['agentlab.slice/a.service', 90 * MI],
      ['system.slice/b.service', null],
    ]);
    expect(alerts.capped(stalls)).toBe(false); // half the stall is not at a limit
    expect(alerts.capped(stalls.slice(0, 1))).toBe(true);
    expect(alerts.capped([])).toBe(false); // nothing to confirm it with
  });

  test('autoheal restarts alert once per container, recover when it is healthy, ignore old lines', async () => {
    const fake = fakeHost();
    const { host } = fake;
    const log = alerts.autohealLog(host.paths.watch);
    mkdirSync(host.paths.watch, { recursive: true });
    const t = T0;
    // autoheal.jsonl is agentctl's: its times are epoch seconds
    appendFileSync(
      log,
      `${JSON.stringify({ at: (t - 2 * HOUR_MS) / SECOND_MS, container: 'old', streak: 6, ok: true })}\n`,
    );
    appendFileSync(log, `${JSON.stringify({ at: t / SECOND_MS, container: 'jellyfin', streak: 7, ok: true })}\n`);
    let health = 'running starting';
    fake.answer = (cmd) => (cmd[1] === 'inspect' ? { code: 0, out: health } : { code: 0, out: '' });
    const first = await check(host, NO_MEMORY, t + 10 * SECOND_MS);
    expect(first.map((n) => [n.key, n.phase, n.title])).toEqual([
      ['autoheal:jellyfin', 'alert', 'jellyfin restarted by autoheal'],
    ]);
    expect(await check(host, NO_MEMORY, t + 25 * SECOND_MS)).toEqual([]); // still starting
    health = 'running healthy';
    expect(await check(host, NO_MEMORY, t + 40 * SECOND_MS)).toEqual([]);
    const back = await check(host, NO_MEMORY, t + 200 * SECOND_MS);
    expect(back.map((n) => [n.key, n.phase])).toEqual([['autoheal:jellyfin', 'recovered']]);
    const kept = await Effect.runPromise(
      AlertsApplierService.make(host, AlertsFilesService.make(), StacksInventoryService.make()).notices,
    );
    expect(kept.map((n) => n.phase)).toEqual(['alert', 'recovered']);
    expect(host.events.list(['alert']).map((e) => e.title)).toEqual([
      'jellyfin is healthy again',
      'jellyfin restarted by autoheal',
    ]);
  });

  test('autoheal names a container gone by the time it fires from the last look, and keeps it until it recovers', async () => {
    const fake = fakeHost();
    const { host } = fake;
    mkdirSync(host.paths.watch, { recursive: true });
    const t = T0;
    const row = {
      service: 'agent',
      stack: 'agentlab-agent-lab',
      state: 'running',
      status: 'Up',
      image: null,
      created: null,
    };
    host.store.dump('containers.json', { at: t, items: [{ name: 'agent-q9', ...row }], stacks: [] });
    appendFileSync(
      alerts.autohealLog(host.paths.watch),
      `${JSON.stringify({ at: t / SECOND_MS, container: 'agent-q9', streak: 7, ok: true })}\n`,
    );
    fake.answer = () => ({ code: 1, out: 'No such object: agent-q9' });
    const [first] = await check(host, NO_MEMORY, t + 10 * SECOND_MS);
    expect(first?.title).toBe('lab (agent) restarted by autoheal');
    expect(first?.body).toBe(
      'Its health check failed 7 times in a row, so it was restarted. Chats in progress may need a nudge.',
    );
    expect(first?.key).toBe('autoheal:agent-q9');
    host.store.dump('containers.json', { at: t + 20 * SECOND_MS, items: [], stacks: [] });
    expect(await check(host, NO_MEMORY, t + 20 * SECOND_MS)).toEqual([]);
    const [back] = await check(host, NO_MEMORY, t + 200 * SECOND_MS);
    expect(back?.title).toBe('lab (agent) is healthy again');
    await check(host, NO_MEMORY, t + 215 * SECOND_MS);
    expect(load(host).names).toEqual({}); // its incident closed
  });

  test('autoheal names a Coolify app from its labels', async () => {
    const fake = fakeHost();
    const { host } = fake;
    mkdirSync(host.paths.watch, { recursive: true });
    const t = T0;
    appendFileSync(
      alerts.autohealLog(host.paths.watch),
      `${JSON.stringify({ at: t / SECOND_MS, container: 'tv-abc', streak: 3, ok: false })}\n`,
    );
    const labels = { 'coolify.type': 'service', 'coolify.serviceName': 'sonarr', 'coolify.resourceName': 'arr' };
    fake.answer = (cmd) => ({
      code: 0,
      out: cmd.includes('{{json .Config.Labels}}') ? JSON.stringify(labels) : 'running unhealthy',
    });
    const [n] = await check(host, NO_MEMORY, t + 10 * SECOND_MS);
    expect([n?.title, n?.body]).toEqual([
      'Sonarr is unhealthy and would not restart',
      'Its health check failed 3 times in a row, and restarting it failed.',
    ]);
  });

  test('services: crash loops and agentlab stacks exited with an error are down; a stop on purpose is not', () => {
    const c = (over: Partial<Container>): Container => ({
      name: 'x',
      service: 'hub',
      stack: 'agentlab-core',
      state: 'running',
      status: 'Up 2 hours',
      image: null,
      created: null,
      ...over,
    });
    expect(alerts.down(c({ state: 'restarting' }))).toBe(true);
    expect(alerts.down(c({ state: 'exited', status: 'Exited (1) 3 minutes ago' }))).toBe(true);
    expect(alerts.down(c({ state: 'exited', status: 'Exited (143) 3 minutes ago' }))).toBe(false);
    expect(alerts.down(c({ state: 'exited', status: 'Exited (1) 3 minutes ago', stack: 'coolify' }))).toBe(false);
    expect(alerts.down(c({}))).toBe(false);
    const file = load(fakeHost().host);
    const cluster = fakeHost().cfg;
    const at = T0;
    const snap = { at, items: [c({ name: 'hub', state: 'restarting' }), c({ name: 'fine' })] };
    const readings = alerts.servicesReadings(snap, file, cluster, at);
    expect(readings.map((r) => [r.key, r.event, r.alert.title])).toEqual([['services:hub', 'bad', 'Hub is down']]);
    expect(alerts.servicesReadings({ ...snap, at: at - 1000 * SECOND_MS }, file, cluster, at)).toEqual([]); // a stale look says nothing
  });

  test('services: an agent down says what it touches; once removed it keeps the name it was given', () => {
    const fake = fakeHost();
    const { host } = fake;
    const file = load(host);
    const agent: Container = {
      name: 'agent-x1',
      service: 'agent',
      stack: 'agentlab-agent-sara',
      state: 'exited',
      status: 'Exited (1) 6 minutes ago',
      image: null,
      created: null,
    };
    const t = T0;
    const later = t + 300 * SECOND_MS;
    alerts.apply(file, alerts.servicesReadings({ at: t, items: [agent] }, file, fake.cfg, t), t);
    const [down] = alerts.apply(
      file,
      alerts.servicesReadings({ at: later, items: [agent] }, file, fake.cfg, later),
      later,
    );
    expect(down?.title).toBe('sara (agent) is down');
    expect(down?.body).toBe(
      'It stopped with an error (exit 1) and has been down for five minutes. Chats in progress may need a nudge.',
    );
    const gone = alerts.servicesReadings(
      { at: later + 30 * SECOND_MS, items: [] },
      file,
      fake.cfg,
      later + 30 * SECOND_MS,
    );
    expect(gone.map((r) => [r.key, r.recovered.title])).toEqual([['services:agent-x1', 'sara (agent) is back']]);
  });

  test('the watchdog: a WSL that runs but takes no new session says there is nothing to do; a restart wins', () => {
    const t = Date.now();
    const line = (at: number, action: string): string =>
      `${JSON.stringify({ at: new Date(at).toISOString(), kind: 'watchdog', action, reason: 'x' })}\n`;
    const file = load(fakeHost().host);
    const [blocked] = alerts.watchdogReadings(line(t - MINUTE_MS, 'blocked'), file, t);
    expect(blocked?.alert.title).toBe('Nothing to do: WSL is running');
    expect(blocked?.alert.body).toContain('was not restarted');
    const both = line(t - 30 * SECOND_MS, 'restart') + line(t - 10 * SECOND_MS, 'blocked');
    const [restart] = alerts.watchdogReadings(both, file, t);
    expect(restart?.alert.title).toBe('The host froze and was restarted');
  });

  test('the watchdog: each new firing once, none from long ago, no recovery push', async () => {
    const fake = fakeHost();
    const { host } = fake;
    const path = join(host.paths.data, 'watchdog.jsonl');
    // as the Windows watchdog appends them (CRLF), a half-written line last
    const line = (at: number, action: string, minutes: number): string =>
      `${JSON.stringify({
        at: new Date(at).toISOString(),
        kind: 'watchdog',
        action,
        reason: `WSL did not answer 3 probes in a row (about ${minutes} minutes): no answer within 60 s`,
      })}\r\n`;
    const t = Date.now();
    writeFileSync(
      path,
      line(t - DAY_MS, 'restart', 6) +
        line(t - 10 * MINUTE_MS, 'recovered', 6) +
        line(t - 5 * MINUTE_MS, 'restart', 6) +
        '{"at": "20',
    );
    fake.cfg = { ...fake.cfg, alerts: { watchdog_log: path } };
    const file = load(host);
    const readFor = async (at: number): Promise<alerts.Reading[]> =>
      alerts.watchdogReadings(await Effect.runPromise(AlertsFilesService.make().tail(path)), file, at);
    const first = alerts.apply(file, await readFor(t), t);
    expect(first.map((n) => [n.kind, n.phase, n.title])).toEqual([
      ['watchdog', 'alert', 'The host froze and was restarted'],
    ]);
    expect(first[0]?.body).toContain('about 6 minutes');
    const later: AlertNotice[] = [];
    for (const at of [t + 15 * SECOND_MS, t + 30 * SECOND_MS, t + 45 * SECOND_MS]) {
      later.push(...alerts.apply(file, await readFor(at), at));
    }
    expect(later).toEqual([]);
    expect(file.machines).toEqual({});
    appendFileSync(path, `\r\n${line(t + 50 * SECOND_MS, 'restart', 8)}`);
    const again = alerts.apply(file, await readFor(t + 60 * SECOND_MS), t + 60 * SECOND_MS);
    expect(again.map((n) => n.phase)).toEqual(['alert']);
  });
});

describe('the disk budget and agents disks', () => {
  const GB = 1e9;
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  function budgetAt(pct: number, at: number, wsl: Disk | null = null): Budget {
    const used = pct * GB;
    const part = (key: Budget['parts'][number]['key'], label: string, bytes: number) => ({
      key,
      label,
      bytes,
      cap: 0,
      inPool: true,
    });
    const level = levelOf(pct, 100);
    return {
      at,
      budget: 100 * GB,
      used,
      pct,
      pool: level,
      level: wsl ? worst(level, wsl.level) : level,
      parts: [part('pool', "Agents' storage", used * 0.6), part('host-agent', 'Host agent', used * 0.4)],
      wsl,
    };
  }

  test('the WSL disk filling alerts and blocks on its own, at the same levels, by % or by what is left', () => {
    const fake = storageHost();
    const file = load(fake.host);
    const t = T0;
    const at = (free: number) =>
      alerts.storageReadings({ budget: budgetAt(40, t, diskOf(120 * GB, free)) }, file, fake.cfg, false, t);
    const wsl = (rs: ReturnType<typeof at>) => rs.filter((r) => r.key.startsWith('storage:wsl'));
    expect(wsl(at(60 * GB)).map((r) => r.event)).toEqual(['good', 'good']);
    const [warn, block] = wsl(at(3.5 * GB));
    expect([warn?.event, block?.event]).toEqual(['bad', 'bad']);
    expect(block?.alert.title).toBe('WSL disk 97% full: new builds blocked');
    expect(warn?.alert.body).toContain('The WSL disk has 3.5 GB free of 120 GB.');
    expect(
      at(3.5 * GB)
        .filter((r) => r.key.startsWith('storage:budget'))
        .map((r) => r.event),
    ).toEqual(['good', 'good']); // the pool has room
  });

  function storageHost(): Fake {
    const fake = fakeHost();
    dirs.push(fake.host.paths.data);
    return fake;
  }

  test('80% alerts once, 95% alerts again, repeats stay quiet, one recovery note once it is well under', () => {
    const fake = storageHost();
    const file = load(fake.host);
    const t = T0;
    const look = (pct: number, i: number): string[] => {
      const now = t + i * SECOND_MS;
      return alerts
        .apply(file, alerts.storageReadings({ budget: budgetAt(pct, now) }, file, fake.cfg, false, now), now)
        .map((n) => `${n.key} ${n.phase}: ${n.title}`);
    };
    expect(look(70, 0)).toEqual([]);
    expect(look(82, 1)).toEqual(['storage:budget alert: Disk budget 82% used']);
    expect(look(85, 2)).toEqual([]);
    expect(look(96, 3)).toEqual(['storage:budget:block alert: Disk budget 96% used: new builds blocked']);
    expect(look(97, 4)).toEqual([]);
    expect(look(91, 5)).toEqual([]); // within 5 points of 95: still blocked
    expect(look(89, 6)).toEqual([]); // the 95% incident clears quietly
    expect(look(76, 7)).toEqual([]);
    expect(look(70, 8)).toEqual(['storage:budget recovered: Disk budget back to 70%']);
    expect(look(70, 9)).toEqual([]);
    expect(file.machines).toEqual({});
  });

  test('the alert names what fills the budget; a stale measurement says nothing', () => {
    const fake = storageHost();
    const file = load(fake.host);
    const [warn, block] = alerts.budgetReadings(budgetAt(96, 0), file, ['sara']);
    expect(warn?.alert.body).toContain("Largest: agents' storage 58 GB, host agent 38 GB.");
    expect(block?.alert.body).toContain('New builds and heavy jobs are blocked until space is freed.');
    expect(block?.tell?.text).toContain('new builds, installs and test runs are refused');
    expect(alerts.storageReadings({ budget: budgetAt(96, 0) }, file, fake.cfg, false, HOUR_MS)).toEqual([]);
  });

  test("an agent's own disk names its agents and the folders that fill it", () => {
    const fake = storageHost();
    fake.cfg = {
      ...fake.cfg,
      storage: { ...fake.cfg.storage, mode: 'per-person' },
      agents: fake.cfg.agents.map((a) => ({ ...a, storage_unit: '/srv/pool' })),
    };
    const file = load(fake.host);
    const t = T0;
    const usage = {
      at: t,
      units: { '/srv/pool': { size: 100 * GB, used: 86 * GB, avail: 14 * GB }, '/srv/empty': null },
      scan: {
        at: t,
        took: SECOND_MS,
        stored: true,
        units: {},
        items: [
          { agent: 'sara', path: '', bytes: 60 * GB },
          { agent: 'sara', path: 'home', bytes: 55 * GB },
          { agent: 'sara', path: 'home/.cache', bytes: 40 * GB },
          { agent: 'idris', path: '', bytes: 20 * GB },
        ],
      },
    };
    const got = alerts.apply(file, alerts.storageReadings(usage, file, fake.cfg, false, t), t);
    expect(got.map((n) => [n.key, n.title])).toEqual([['storage:/srv/pool', 'The pool disk is 86% full']]);
    expect(got[0]?.body).toBe(
      '14 GB left. Most of it: sara home/.cache 40 GB, idris folder 20 GB. Agents on it: sara, idris.',
    );
  });

  test("on a shared pool the agents' storage is what they hold and what is left in the pool, blocked at 95%", () => {
    const fake = storageHost();
    fake.cfg = { ...fake.cfg, storage: { ...fake.cfg.storage, mode: 'shared' } };
    const file = load(fake.host);
    const t = T0;
    const budget: Budget = {
      ...budgetAt(70, t),
      parts: [{ key: 'pool', label: 'Agents', bytes: 59 * GB, cap: 62 * GB, inPool: true }],
    };
    const look = (avail: number): alerts.Reading[] => {
      const pool = { size: 100 * GB, used: 100 * GB - avail, avail };
      return alerts.storageReadings({ at: t, budget, pool }, file, fake.cfg, false, t);
    };
    expect(alerts.apply(file, look(23 * GB), t)).toEqual([]); // 95% of its planned share, 23 GB left
    const got = alerts.apply(file, look(3 * GB), t);
    expect(got.map((n) => [n.key, n.title])).toEqual([
      ['storage:pool', "The agents' storage is 95% full"],
      ['storage:pool:block', "The agents' storage is 95% full: new builds blocked"],
    ]); // both here; check() keeps the second alone
  });

  test('a crossing pushes one notice and tells every agent in its newest T3 chat, once', async () => {
    const fake = storageHost();
    const { host } = fake;
    const t = Date.now();
    const folder = join(host.paths.data, 'hostagent');
    fake.cfg = { ...fake.cfg, host_agent: { id: 'host', folder } };
    fake.answer = (cmd) =>
      cmd[1] === 'ps'
        ? { code: 0, out: cmd.some((c) => c.endsWith('agentlab-agent-sara')) ? 'c-sara\n' : 'c-idris\n' }
        : accountsAnswer({ chat: 'newest', own: false });
    saveUsage(host.store, { budget: budgetAt(97, t) }); // usage.json keeps epoch seconds
    const first = await check(host, NO_MEMORY, t);
    expect(first.map((n) => n.key)).toEqual(['storage:budget:block']); // past both levels at once: one push
    const told = fake.calls.filter((c) => c.cmd.at(-1)?.endsWith('/api/t3/notice'));
    expect(told.map((c) => [c.cmd.slice(0, 6).join(' '), c.cmd.at(-1)])).toEqual([
      ['docker exec -i -u agent c-sara', 'http://127.0.0.1:8790/api/t3/notice'],
      ['docker exec -i -u agent c-idris', 'http://127.0.0.1:8790/api/t3/notice'],
      ['curl -sS --max-time 60 -H @-', `http://${HOST_AGENT_ADDRESS}:8790/api/t3/notice`],
    ]); // the host agent's on the host's side of the edge network
    const at = told[0]?.cmd.indexOf('--data-binary') ?? -2;
    const body = JSON.parse(told[0]?.cmd[at + 1] ?? '{}') as { text: string };
    expect(body.text).toStartWith("Notice from agentlab: the machine's disk budget is 97% used,");
    expect(told.every((c) => c.opts.stdin?.startsWith('x-accounts-key: '))).toBe(true); // the key never in argv
    expect(await check(host, NO_MEMORY, t + 15 * SECOND_MS)).toEqual([]);
    expect(fake.calls.filter((c) => c.cmd.at(-1)?.endsWith('/api/t3/notice'))).toHaveLength(3);
  });

  test('a storage warning tells the agents at the crossing, with the permission to delete, not after a cleanup', async () => {
    const fake = storageHost();
    fake.answer = (cmd) =>
      cmd[1] === 'ps' ? { code: 0, out: 'c-1\n' } : accountsAnswer({ chat: 'newest', own: false });
    const t = Date.now();
    const told = (): { text: string }[] =>
      fake.calls
        .filter((c) => c.cmd.at(-1)?.endsWith('/api/t3/notice'))
        .map((c) => JSON.parse(c.cmd[c.cmd.indexOf('--data-binary') + 1] ?? '{}') as { text: string });
    const wsl = (at: number, free: number): Promise<AlertNotice[]> => {
      saveUsage(fake.host.store, { at, budget: budgetAt(40, at, diskOf(120 * GB, free * 120 * GB)) });
      return check(fake.host, NO_MEMORY, at);
    };
    // the disks are trimmed first: what was read before says nothing yet
    expect(await wsl(t, 0.17)).toEqual([]);
    expect(await wsl(t + 15 * SECOND_MS, 0.17)).toEqual([]);
    expect(told()).toEqual([]);
    expect(fake.calls.filter((c) => c.cmd.at(-1) === 'agentlab-fstrim.service' && c.cmd[1] === 'start')).toHaveLength(
      1,
    );
    const first = await wsl(t + 10 * MINUTE_MS, 0.17);
    expect(first.map((n) => n.key)).toEqual(['storage:wsl']);
    expect(told()).toHaveLength(2); // both agents, the same look
    for (const { text } of told()) {
      expect(text).toStartWith("Notice from agentlab: the machine's disk is 83% full.");
      expect(text).toContain("You have the owner's permission to start deleting right away, without asking.");
      expect(text).toContain('Never delete anything with unsaved work');
    }
    await check(fake.host, NO_MEMORY, t + 10 * MINUTE_MS + 15 * SECOND_MS);
    expect(told()).toHaveLength(2); // once per crossing
  });

  test('a disk about to be full is told at once, before its trim is done', async () => {
    const fake = storageHost();
    const t = Date.now();
    saveUsage(fake.host.store, { at: t, budget: budgetAt(40, t, diskOf(100 * GB, 4 * GB)) });
    expect((await check(fake.host, NO_MEMORY, t)).map((n) => n.key)).toContain('storage:wsl:block');
  });

  test('a disk that stays full is trimmed every half hour and keeps its incident', async () => {
    const fake = storageHost();
    const t = Date.now();
    const notices: number[] = [];
    for (let i = 0; i <= 7; i++) {
      const at = t + i * 10 * MINUTE_MS;
      // the look between two measurements sees the old one
      if (i) notices.push((await check(fake.host, NO_MEMORY, at - SECOND_MS)).length);
      saveUsage(fake.host.store, { at, budget: budgetAt(40, at, diskOf(100 * GB, 18 * GB)) });
      notices.push((await check(fake.host, NO_MEMORY, at)).length);
    }
    expect(notices.filter(Boolean)).toEqual([1]);
    expect(load(fake.host).trimmed).toBe(t + 60 * MINUTE_MS);
  });

  test('a disk that a trim brings back under the level tells nobody', async () => {
    const fake = storageHost();
    const t = Date.now();
    for (const [at, pct] of [
      [t, 84],
      [t + 10 * MINUTE_MS, 77],
    ] as const) {
      saveUsage(fake.host.store, { at, budget: budgetAt(40, at, diskOf(100 * GB, (100 - pct) * GB)) });
      expect(await check(fake.host, NO_MEMORY, at)).toEqual([]);
    }
    expect(fake.calls.map((c) => c.cmd.at(-1))).toContain('agentlab-fstrim.service');
    expect(fake.calls.some((c) => c.cmd.at(-1)?.endsWith('/api/t3/notice'))).toBe(false);
  });

  test('storage that keeps filling tells the agents again, not while it hovers, and each notice trims the disks', async () => {
    const fake = storageHost();
    fake.answer = (cmd) =>
      cmd[1] === 'ps' ? { code: 0, out: 'c-1\n' } : accountsAnswer({ chat: 'newest', own: false });
    const t = Date.now();
    const count = (last: string): number => fake.calls.filter((c) => c.cmd.at(-1)?.endsWith(last)).length;
    const got: number[][] = [];
    for (const [i, pct] of [82, 82, 84, 83, 86, 86, 76, 79, 83, 70, 70].entries()) {
      const at = t + i * 3 * MINUTE_MS;
      saveUsage(fake.host.store, { at, budget: budgetAt(40, at, diskOf(100 * GB, (100 - pct) * GB)) });
      const notices = await check(fake.host, NO_MEMORY, at);
      got.push([pct, notices.length, count('/api/t3/notice'), count('agentlab-fstrim.service') / 2]);
    }
    expect(got).toEqual([
      [82, 0, 0, 1], // trimmed first
      [82, 1, 2, 2],
      [84, 0, 2, 2],
      [83, 0, 2, 2],
      [86, 0, 4, 2], // both agents again; nothing more is pushed to the owner
      [86, 0, 4, 2],
      [76, 0, 4, 2],
      [79, 0, 4, 2], // back up, still under the warning
      [83, 0, 6, 2],
      [70, 1, 6, 3],
      [70, 0, 6, 3],
    ]);
    expect(load(fake.host).told).toEqual({});
  });

  test('a shared pool filling tells the host agent too, a disk of one person does not', () => {
    const fake = storageHost();
    const file = load(fake.host);
    const budget: Budget = {
      ...budgetAt(70, T0),
      parts: [{ key: 'pool', label: 'Agents', bytes: 50 * GB, cap: 62 * GB, inPool: true }],
    };
    const told = (mode: 'shared' | 'per-person'): (string[] | undefined)[] => {
      const cfg = {
        ...fake.cfg,
        storage: { ...fake.cfg.storage, mode },
        agents: fake.cfg.agents.map((a) => ({ ...a, storage_unit: '/srv/pool' })),
      };
      const units = { '/srv/pool': { size: 100 * GB, used: 85 * GB } } as unknown as Usage['units'];
      return alerts
        .storageReadings({ at: T0, budget, units }, file, cfg, true, T0)
        .filter((r) => /^storage:(pool|\/srv\/pool)$/.test(r.key))
        .map((r) => r.tell?.agents);
    };
    expect(told('shared')).toEqual([['sara', 'idris', 'host agent']]);
    expect(told('per-person')).toEqual([['sara', 'idris']]);
  });

  test("a notice asks with its chat's title; the chat it started is kept and the next of its kind goes there", async () => {
    const fake = storageHost();
    const answered = { chat: 'fresh', own: true };
    fake.answer = (cmd) => (cmd[1] === 'ps' ? { code: 0, out: 'c-1\n' } : accountsAnswer(answered));
    const t = Date.now();
    const asked = (): { title: string; chat: string }[] =>
      fake.calls
        .filter((c) => c.cmd.at(-1)?.endsWith('/api/t3/notice'))
        .map((c) => JSON.parse(c.cmd[c.cmd.indexOf('--data-binary') + 1] ?? '{}') as { title: string; chat: string });
    saveUsage(fake.host.store, { at: t, budget: budgetAt(40, t, diskOf(120 * GB, 0.17 * 120 * GB)) });
    fake.host.store.dump('alerts.json', { ...load(fake.host), trimmed: t - 10 * MINUTE_MS });
    await check(fake.host, NO_MEMORY, t);
    const first = asked();
    expect(first).toHaveLength(2);
    expect(first.map((a) => [a.title, a.chat])).toEqual(first.map(() => ['Disk 83% full: free space', '']));
    expect(Object.values(load(fake.host).chats)).toEqual(first.map(() => 'fresh'));
    const later = t + 20 * SECOND_MS;
    saveUsage(fake.host.store, { at: later, budget: budgetAt(40, later, diskOf(120 * GB, 3.5 * GB)) });
    await check(fake.host, NO_MEMORY, later);
    expect(
      asked()
        .slice(first.length)
        .map((a) => a.chat),
    ).toEqual(first.map(() => 'fresh'));
  });

  test("a notice that went into a chat of the owner's keeps nothing, and drops a chat it kept that is closed", async () => {
    const fake = storageHost();
    fake.answer = (cmd) =>
      cmd[1] === 'ps' ? { code: 0, out: 'c-1\n' } : accountsAnswer({ chat: 'owner', own: false });
    const t = Date.now();
    const file = load(fake.host);
    file.chats = { 'sara:storage': 'closed', 'idris:storage': 'closed' };
    file.trimmed = t - 10 * MINUTE_MS;
    fake.host.store.dump('alerts.json', file);
    saveUsage(fake.host.store, { at: t, budget: budgetAt(40, t, diskOf(120 * GB, 0.17 * 120 * GB)) });
    await check(fake.host, NO_MEMORY, t);
    expect(load(fake.host).chats).toEqual({});
  });

  test('an alerts.json from before still has its held key and loads', () => {
    const file = alerts.loadFile({ machines: {}, held: { 'storage:wsl': { at: 1, tell: { agents: [], text: '' } } } });
    expect(file.machines).toEqual({});
    expect('held' in file).toBe(false);
  });
});

describe('jobs the memory guard ended', () => {
  const CID = 'ab12cd34ef56';
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test('a job’s chat is asked for by either shape of id, and never becomes the kept notice chat', async () => {
    for (const thread of [`mcp:launch:${'a1'.repeat(32)}`, `thread:delegated-task:command%3A${'x'.repeat(150)}`]) {
      const fake = fakeHost();
      dirs.push(fake.host.paths.data);
      fake.answer = (cmd) =>
        cmd[1] === 'ps' ? { code: 0, out: `${CID}\n` } : accountsAnswer({ chat: thread, own: false });
      const file = load(fake.host);
      file.chats = { 'sara:memory': 'kept' };
      fake.host.store.dump('alerts.json', file);
      mkdirSync(fake.host.paths.watch, { recursive: true });
      appendFileSync(
        join(fake.host.paths.watch, 'memguard.jsonl'),
        `${JSON.stringify({ at: T0 / 1000, cgroup: `docker-${CID}ff.scope`, command: 'bun', bytes: 1, limit: 0, why: 'stall', thread })}\n`,
      );
      await check(fake.host, NO_MEMORY, T0);
      const asked = fake.calls
        .filter((c) => c.cmd.at(-1)?.endsWith('/api/t3/notice'))
        .map((c) => JSON.parse(c.cmd[c.cmd.indexOf('--data-binary') + 1] ?? '{}') as { chat: string; about: string });
      expect(asked.map((a) => [a.chat, a.about])).toContainEqual(['kept', thread]);
      expect(load(fake.host).chats['sara:memory']).toBe('kept');
    }
  });

  test('the third job of an agent ended within 30 minutes is pushed, once while it goes on', async () => {
    const fake = fakeHost();
    dirs.push(fake.host.paths.data);
    fake.answer = (cmd) =>
      cmd[1] === 'ps'
        ? { code: 0, out: cmd.some((c) => c.endsWith('agentlab-agent-sara')) ? `${CID}\n` : 'other\n' }
        : accountsAnswer({ chat: 'job-chat', own: false });
    mkdirSync(fake.host.paths.watch, { recursive: true });
    const look = async (min: number, command?: string): Promise<[string, boolean][]> => {
      const at = T0 + min * MINUTE_MS;
      if (command) {
        appendFileSync(
          join(fake.host.paths.watch, 'memguard.jsonl'),
          `${JSON.stringify({ at: at / 1000, cgroup: `docker-${CID}ff.scope`, command, bytes: 7 * 2 ** 30, limit: 6 * 2 ** 30, why: 'cap', thread: 'job-chat' })}\n`,
        );
      }
      const notices = await check(fake.host, NO_MEMORY, at);
      return notices.map((n) => [n.key, n.silent === true]);
    };

    expect(await look(0, 'a.ts')).toEqual([['memory:job:sara', true]]);
    for (const min of [1, 7, 8]) await look(min); // the first incident clears
    expect(await look(10, 'b.ts')).toEqual([['memory:job:sara', true]]);
    for (const min of [11, 17, 18]) await look(min);
    const third = await look(20, 'c.ts');
    expect(third).toEqual([
      ['memory:job:sara', true],
      ['memory:job:sara:often', false],
    ]);
    const notices = load(fake.host).notices;
    expect(notices.at(-1)?.title).toBe('sara (agent): jobs keep being ended for memory');
    expect(notices.at(-1)?.body).toStartWith('3 in the last 30 minutes, the latest c.ts: ');
    expect((await look(29, 'd.ts')).filter(([, silent]) => !silent)).toEqual([]); // the same spell
    for (const min of [35, 40, 45, 50, 60]) await look(min);
    expect(load(fake.host).machines).toEqual({});
    expect(await look(120, 'e.ts')).toEqual([['memory:job:sara', true]]); // the count starts again
  });

  test('the agent is told in the job’s chat each time, told off on a repeat; one kill is not pushed', async () => {
    const fake = fakeHost();
    dirs.push(fake.host.paths.data);
    fake.answer = (cmd) =>
      cmd[1] === 'ps'
        ? { code: 0, out: cmd.some((c) => c.endsWith('agentlab-agent-sara')) ? `${CID}\n` : 'other\n' }
        : accountsAnswer({ chat: 'job-chat', own: false });
    mkdirSync(fake.host.paths.watch, { recursive: true });
    const t = T0;
    const kill = (at: number): void => {
      appendFileSync(
        join(fake.host.paths.watch, 'memguard.jsonl'),
        `${JSON.stringify({ at: at / 1000, cgroup: `docker-${CID}ff.scope`, command: 'bun sync.ts', bytes: 7 * 2 ** 30, limit: 6 * 2 ** 30, why: 'cap', thread: 'job-chat' })}\n`,
      );
    };
    const told = (): { about: string; text: string }[] =>
      fake.calls
        .filter((c) => c.cmd.at(-1)?.endsWith('/api/t3/notice'))
        .map((c) => JSON.parse(c.cmd[c.cmd.indexOf('--data-binary') + 1] ?? '{}') as { about: string; text: string });

    kill(t);
    const first = await check(fake.host, NO_MEMORY, t);
    expect(first.map((n) => [n.key, n.title, n.silent])).toEqual([
      ['memory:job:sara', 'sara (agent): a job was ended for its memory', true],
    ]);
    expect(told().map((ask) => ask.about)).toEqual(['job-chat']);
    expect(told()[0]?.text).toContain('ended `bun sync.ts`: it used 7.0 GB of memory, and one job may use 6.0 GB.');
    expect(told()[0]?.text).toContain('`docker run --memory` does not limit anything');

    kill(t + MINUTE_MS);
    expect(await check(fake.host, NO_MEMORY, t + MINUTE_MS)).toEqual([]); // the same incident
    expect(told()).toHaveLength(2);
    expect(told()[1]?.text).toContain('ended `bun sync.ts` again');
    expect(told()[1]?.text).toContain('Do not run it again while other heavy jobs run');

    for (let m = 2; m < 10; m++) expect(await check(fake.host, NO_MEMORY, t + m * MINUTE_MS)).toEqual([]);
    expect(load(fake.host).machines['memory:job:sara']).toBeUndefined();
    expect(told()).toHaveLength(2);
  });
});

describe('the server stalling under its VM', () => {
  // A /proc under the fake host's data: a balloon counter, the pressure files and, while `frozen`, one process of
  // agentlab's in D. The same folder is rewritten between looks.
  function proc(host: Host) {
    const root = join(host.paths.data, 'stallproc');
    const files: alerts.MemoryFiles = {
      ...NO_MEMORY,
      stall: { proc: root, hungCount: join(root, 'hung'), kernelLog: () => null },
    };
    const write = (inflate: number, frozen: boolean): void => {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(join(root, 'pressure'), { recursive: true });
      const psi = 'some avg10=0.00 avg60=0 avg300=0 total=1\nfull avg10=0.00 avg60=0 avg300=0 total=1\n';
      writeFileSync(join(root, 'pressure', 'memory'), psi);
      writeFileSync(join(root, 'pressure', 'io'), psi);
      writeFileSync(join(root, 'vmstat'), `balloon_inflate ${inflate}\nballoon_deflate 0\n`);
      writeFileSync(join(root, 'hung'), '0\n');
      if (!frozen) return;
      mkdirSync(join(root, '4242'));
      const stat = `4242 (bun) D 1 ${Array.from({ length: 17 }, () => '0').join(' ')} 555 0`;
      writeFileSync(join(root, '4242', 'stat'), stat);
      writeFileSync(join(root, '4242', 'cgroup'), '0::/agentlab.slice/docker-ab.scope\n');
      writeFileSync(join(root, '4242', 'wchan'), 'kvm_async_pf_task_wait_schedule');
    };
    return { files, write };
  }

  test('a squeezing balloon and a frozen process raise one alert with the numbers, and clear on their own', async () => {
    const { host } = fakeHost();
    const { files, write } = proc(host);
    const applier = AlertsApplierService.make(host, AlertsFilesService.make(files), StacksInventoryService.make());
    const look = (s: number) => Effect.runPromise(applier.look(T0 + s * MINUTE_MS));
    write(0, true);
    expect(await look(0)).toEqual([]);
    const kept = (): { stalled: boolean; numbers: string[] } => host.store.load('stall.json') as never;
    expect(kept().stalled).toBe(false);
    for (const [m, inflate] of [
      [1, 120_000],
      [2, 240_000],
    ] as const) {
      write(inflate, true);
      expect(await look(m)).toEqual([]); // held for two minutes before it alerts
    }
    write(360_000, true);
    const raised = await look(3);
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({
      kind: 'memory',
      key: alerts.STALL_KEY,
      phase: 'alert',
      title: 'The server is stalling',
    });
    expect(raised[0]?.body).toContain('contact the provider');
    expect(raised[0]?.body).toContain('A reboot clears frozen processes');
    expect(raised[0]?.body).toMatch(/balloon is taking \d+ MB a minute/);
    expect(raised[0]?.body).toContain('frozen in uninterruptible I/O');
    expect(kept().stalled).toBe(true);
    write(360_000, true);
    expect(await look(4)).toEqual([]); // one alert per incident
    // the balloon stops and the process wakes: it clears after its hold, with a recovery note
    write(360_000, false);
    expect(await look(5)).toEqual([]);
    expect(kept().stalled).toBe(false);
    const cleared = await look(11);
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatchObject({ key: alerts.STALL_KEY, phase: 'recovered' });
  });

  test('a host without the files is not looked at, and writes no verdict', async () => {
    const { host } = fakeHost();
    expect(await check(host, NO_MEMORY, T0)).toEqual([]);
    expect(host.store.load('stall.json')).toBeUndefined();
  });
});
