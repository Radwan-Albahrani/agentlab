// Code deploys in place: each service's key in a release, the restarts a new release needs, and what a failed one leaves.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as deploy from '#agentctl/src/features/stacks/utils/deploy.ts';
import { parseStatus } from '#agentctl/src/features/updates/utils/agentreload.ts';
import * as reload from '#agentctl/src/features/updates/utils/reload.ts';
import * as util from '#agentctl/src/utils/util.ts';
import { Failed, Plan, REPO } from '#agentctl/src/utils/util.ts';
import { importedFiles } from '@agentlab/platform/imports';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

let dir = '';
let done: () => void = () => undefined;
let now = 1000;

const ENTRY = 'apps/backend/src/entry';

// A release folder of a small workspace: the backend's entries for the gate, hub, docket and channels, the gate and the
// hub over one shared package; `mounted` writes its marker.
function release(name: string, edits: Record<string, string> = {}, layout: number | null = 2): void {
  const files: Record<string, string> = {
    'package.json': '{"workspaces":["apps/*","packages/*"]}',
    'bun.lock': 'lock',
    'bunfig.toml': '',
    'packages/log/package.json': '{"name":"@agentlab/log"}',
    'packages/log/src/index.ts': 'log();',
    'apps/backend/package.json': '{"name":"@agentlab/backend","dependencies":{"@agentlab/log":"workspace:*"}}',
    [`${ENTRY}/gate.ts`]: `import '@agentlab/log';\ngate();`,
    [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub();`,
    [`${ENTRY}/docket.ts`]: `import '../docket/store.ts';\ndocket();`,
    'apps/backend/src/docket/store.ts': 'store();',
    [`${ENTRY}/channels.ts`]: 'channels();',
    [`${ENTRY}/host.ts`]: `import '../features/jobs/worker.ts';\nhost();`,
    'apps/backend/src/features/jobs/worker.ts': `new Worker(new URL('../deps/upgrade.ts', import.meta.url));`,
    'apps/backend/src/features/deps/upgrade.ts': 'upgrade();',
    ...edits,
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, rel, '..'), { recursive: true });
    writeFileSync(join(dir, name, rel), text);
  }
  if (layout !== null) writeFileSync(join(dir, name, '.layout'), `${layout}\n`);
}

function switchTo(name: string): void {
  rmSync(join(dir, 'current'), { force: true });
  symlinkSync(name, join(dir, 'current'));
}

// The host as reload reads it: running containers per stack service, their health, and the restarts asked of Docker.
function docker(
  opts: { unhealthy?: string[]; down?: string[]; unmounted?: string[]; running?: string[]; stopped?: boolean } = {},
): {
  restarted: string[][];
  systemctl: string[][];
} {
  const calls = { restarted: [] as string[][], systemctl: [] as string[][] };
  const state = JSON.stringify({ Running: true, Restarting: false, StartedAt: 't', Health: { Status: 'healthy' } });
  spyOn(deploy, 'containers').mockImplementation((_cfg, stack, service) =>
    opts.down?.includes(`${stack}/${service}`) ? [] : [`c-${stack}-${service ?? ''}`],
  );
  spyOn(util, 'run').mockImplementation((cmd) => {
    if (cmd[1] === 'exec' && cmd.includes('status')) {
      // an agent's supervisor: its programs run for 10 s, but those on demand that are not in `running`
      const names = cmd.slice(cmd.indexOf('status') + 1);
      const lines = names.map((n) =>
        n === 'code-mode' && !opts.running?.includes(n)
          ? `${n} STOPPED Dec 08 05:14 PM`
          : `${n} RUNNING pid 9, uptime 0:00:10`,
      );
      return [0, lines.join('\n')];
    }
    if (cmd[0] === 'systemctl') {
      calls.systemctl.push(cmd);
      return [opts.stopped && cmd[1] === 'is-active' ? 3 : 0, ''];
    }
    if (cmd[1] === 'exec') return [0, ''];
    if (cmd[1] !== 'inspect') return [0, ''];
    if (cmd[3]?.includes('.Mounts'))
      return [0, opts.unmounted?.some((u) => cmd.at(-1)?.includes(u)) ? '/home ' : '/home /opt/agentlab/releases '];
    const bad = opts.unhealthy?.some((u) => cmd.at(-1)?.includes(u));
    return [0, bad ? state.replace('healthy', 'unhealthy') : state];
  });
  spyOn(util, 'runAsync').mockImplementation((cmd) => {
    calls.restarted.push(cmd.slice(2));
    return Promise.resolve([0, '']);
  });
  return calls;
}

const sleep = (s: number): Promise<void> => {
  now += s;
  return Promise.resolve();
};

beforeEach(() => {
  quiet();
  [dir, done] = tempDir();
  now = 1000;
  spyOn(util.clock, 'now').mockImplementation(() => now);
  deploy.DEPLOYED.clear();
});

afterEach(() => {
  mock.restore();
  deploy.DEPLOYED.clear();
  done();
});

function cfg(): ReturnType<typeof resolve> {
  const c = resolve(BASE);
  return { ...c, data: join(dir, 'data') };
}

describe('the key of a unit', () => {
  test('it moves with the files the unit runs and the lock, and with nothing else', () => {
    release('a');
    release('b', { [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub(2);` });
    release('c', { 'apps/backend/src/docket/store.ts': 'store(2);' });
    release('d', { 'bun.lock': 'lock 2' });
    release('e', { 'apps/backend/src/docket/unread.ts': 'unread();' });
    release('f', { 'apps/backend/drizzle/docket/0001_init/migration.sql': 'create table t (id int);' });
    const key = (name: string, id: string, reads: string[] = []): string =>
      reload.codeKey(join(dir, name), { id, entry: `${ENTRY}/${id}.ts`, reads });
    expect(key('b', 'hub')).not.toBe(key('a', 'hub'));
    expect(key('b', 'gate')).toBe(key('a', 'gate'));
    expect(key('c', 'docket')).not.toBe(key('a', 'docket'));
    expect(key('c', 'hub')).toBe(key('a', 'hub'));
    for (const id of ['gate', 'hub']) expect(key('d', id)).not.toBe(key('a', id));
    // a file no entry imports is no change, a folder an entry reads is
    expect(key('e', 'docket')).toBe(key('a', 'docket'));
    const migrations = ['apps/backend/drizzle/docket'];
    expect(key('f', 'docket', migrations)).not.toBe(key('a', 'docket', migrations));
    expect(key('f', 'docket')).toBe(key('a', 'docket'));
  });

  test('the host units move with every file the host entry reaches, the worker and the program it starts included', () => {
    release('a');
    release('b', {
      'apps/backend/src/features/jobs/worker.ts': `new Worker(new URL('../deps/upgrade.ts', import.meta.url));//`,
    });
    release('c', { 'apps/backend/src/features/deps/upgrade.ts': 'upgrade(2);' });
    release('d', { [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub(2);` });
    const key = (name: string): string =>
      reload.codeKey(join(dir, name), { id: 'host', entry: `${ENTRY}/host.ts`, reads: [] });
    expect(key('b')).not.toBe(key('a'));
    expect(key('c')).not.toBe(key('a'));
    expect(key('d')).toBe(key('a'));
  });

  test("the host entry's real files include the worker and the upgrade the watcher runs", () => {
    const files = importedFiles(REPO, ['apps/backend/src/entry/host.ts']);
    expect(files).toContain('apps/backend/src/features/jobs/host/utils/worker.ts');
    expect(files).toContain('apps/backend/src/features/deps/utils/upgrade.ts');
  });

  test("the services are the gate, the hub, Docket and each person's channels service", () => {
    expect(reload.units(cfg()).map((u) => u.id)).toEqual(['gate', 'hub', 'docket']);
    const c = resolve(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);
    expect(reload.units(c).map((u) => u.id)).toEqual(['gate', 'hub', 'docket', 'channels-sara-example-com']);
  });
});

describe('reload', () => {
  test('a new release restarts only the services its change reaches, side by side', async () => {
    release('a');
    switchTo('a');
    const first = docker();
    const c = cfg();
    expect((await reload.reload(c, new Plan(false), sleep, dir)).restarted).toEqual(['docket', 'gate', 'hub']);
    expect(first.restarted.length).toBe(3);
    mock.restore();
    now = 1000;
    spyOn(util.clock, 'now').mockImplementation(() => now);
    release('b', { [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub(2);` });
    switchTo('b');
    const calls = docker();
    const out = await reload.reload(c, new Plan(false), sleep, dir);
    expect(out.restarted).toEqual(['hub']);
    expect(calls.restarted).toEqual([['c-agentlab-core-hub']]);
    expect(out.containers).toEqual(['c-agentlab-core-hub']);
    expect(reload.recorded(c)['hub']?.release).toBe('b');
    expect(reload.recorded(c)['gate']?.release).toBe('a');
  });

  test('a change to the watcher worker, or to the program it starts, restarts the host units; no other change does', async () => {
    const restarts = (calls: { systemctl: string[][] }): string[] =>
      calls.systemctl.filter((c) => c[1] === 'restart').map((c) => c.at(-1) ?? '');
    const worker = 'apps/backend/src/features/jobs/worker.ts';
    const upgrade = 'apps/backend/src/features/deps/upgrade.ts';
    const c = cfg();
    const step = async (name: string, edits: Record<string, string>): Promise<string[]> => {
      mock.restore();
      spyOn(util.clock, 'now').mockImplementation(() => now);
      release(name, edits);
      switchTo(name);
      const calls = docker();
      await reload.reload(c, new Plan(false), sleep, dir);
      return restarts(calls);
    };
    const units = ['agentlab-watch.service', 'agentlab-throttle.service'];
    expect(await step('a', {})).toEqual(units); // none recorded yet: the units may run an older release
    expect(await step('b', { 'README.md': 'docs' })).toEqual([]);
    expect(await step('c', { [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub(2);` })).toEqual([]);
    expect(await step('d', { [worker]: `new Worker(new URL('../deps/upgrade.ts', import.meta.url));//` })).toEqual(
      units,
    );
    expect(await step('e', { [upgrade]: 'upgrade(2);' })).toEqual(units);
    expect(reload.recorded(c)['host']?.release).toBe('e');
  });

  test('a host unit that is not running is not started by a reload', async () => {
    release('a');
    switchTo('a');
    const calls = docker({ stopped: true });
    await reload.reload(cfg(), new Plan(false), sleep, dir);
    expect(calls.systemctl.filter((c) => c[1] === 'restart')).toEqual([]);
  });

  test('a release nothing of which a service runs changes restarts nothing', async () => {
    release('a');
    switchTo('a');
    docker();
    const c = cfg();
    await reload.reload(c, new Plan(false), sleep, dir);
    mock.restore();
    spyOn(util.clock, 'now').mockImplementation(() => now);
    release('b', { 'README.md': 'docs' });
    switchTo('b');
    const calls = docker();
    expect((await reload.reload(c, new Plan(false), sleep, dir)).restarted).toEqual([]);
    expect(calls.restarted).toEqual([]);
  });

  test('a service whose container this run recreated started on the current release: it is recorded, not restarted', async () => {
    release('a');
    switchTo('a');
    const calls = docker();
    deploy.DEPLOYED.add('agentlab-core');
    const c = cfg();
    const out = await reload.reload(c, new Plan(false), sleep, dir);
    expect(out.recorded.sort()).toEqual(['gate', 'hub']);
    expect(out.restarted).toEqual(['docket']);
    expect(calls.restarted).toEqual([['c-agentlab-docket-docket']]);
  });

  test('a stopped service stays stopped and unrecorded', async () => {
    release('a');
    switchTo('a');
    const calls = docker({ down: ['agentlab-docket/docket'] });
    const c = cfg();
    expect((await reload.reload(c, new Plan(false), sleep, dir)).restarted).toEqual(['gate', 'hub']);
    expect(calls.restarted.flat()).not.toContain('c-agentlab-docket-docket');
    expect(reload.recorded(c)['docket']).toBeUndefined();
  });

  test('a service that does not come up healthy fails the reload after the others finished, and is restarted again next time', async () => {
    release('a');
    switchTo('a');
    docker();
    const c = cfg();
    await reload.reload(c, new Plan(false), sleep, dir);
    mock.restore();
    spyOn(util.clock, 'now').mockImplementation(() => now);
    release('b', { 'packages/log/src/index.ts': 'log(2);' });
    switchTo('b');
    const calls = docker({ unhealthy: ['hub'] });
    const error = await reload.reload(c, new Plan(false), sleep, dir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Failed);
    expect((error as Error).message).toContain('hub was unhealthy after 90 s');
    expect(calls.restarted.length).toBe(2); // the gate went too, and stayed up
    expect(reload.recorded(c)['gate']?.release).toBe('b');
    expect(reload.recorded(c)['hub']).toBeUndefined();
    // the release before is back: the hub, whose start is unknown, is restarted onto it; the gate is too, by its key
    mock.restore();
    spyOn(util.clock, 'now').mockImplementation(() => now);
    switchTo('a');
    const back = docker();
    expect((await reload.reload(c, new Plan(false), sleep, dir)).restarted).toEqual(['gate', 'hub']);
    expect(back.restarted.length).toBe(2);
  });

  test('a release built before mounts has nothing to restart in place', async () => {
    release('old', {}, null);
    switchTo('old');
    const calls = docker();
    const out = await reload.reload(cfg(), new Plan(false), sleep, dir);
    expect(out).toEqual({ host: [], restarted: [], recorded: [], containers: [] });
    expect(calls.restarted).toEqual([]);
  });

  test('a dry run says what would restart and restarts nothing', async () => {
    release('a');
    switchTo('a');
    const calls = docker();
    await reload.reload(cfg(), new Plan(true), sleep, dir);
    expect(calls.restarted).toEqual([]);
    expect(util.OUT.changes.map((c) => c.change)).toContain('restart hub onto release a');
  });

  test('the releases some service still runs are listed for the launcher to keep', async () => {
    release('a');
    switchTo('a');
    docker();
    const c = cfg();
    await reload.reload(c, new Plan(false), sleep, dir);
    mock.restore();
    spyOn(util.clock, 'now').mockImplementation(() => now);
    release('b', { [`${ENTRY}/hub.ts`]: `import '@agentlab/log';\nhub(2);` });
    switchTo('b');
    docker();
    await reload.reload(c, new Plan(false), sleep, dir);
    expect(readFileSync(join(dir, '.inuse'), 'utf8')).toBe('a\nb\n');
  });
});

// A release that also holds the agents' commands (layout 3): the Accounts app and one bundle each.
function agentRelease(name: string, edits: Record<string, string> = {}): void {
  release(
    name,
    {
      [`${ENTRY}/accounts.ts`]: 'accounts();',
      'bin/agent-worker': 'worker',
      'bin/agent-shim-sync': 'shim',
      'bin/docker-on-demand': 'proxy',
      ...edits,
    },
    3,
  );
}

describe('the agents', () => {
  const programs = (calls: { restarted: string[][] }, agent: string): string[] =>
    calls.restarted
      .filter((r) => r[0] === `c-agentlab-agent-${agent}-agent`)
      .flatMap((r) => r.slice(r.indexOf('restart') + 1));

  async function first(c: ReturnType<typeof cfg>): Promise<void> {
    agentRelease('a');
    switchTo('a');
    docker();
    await reload.reload(c, new Plan(false), sleep, dir);
    mock.restore();
    now = 1000;
    spyOn(util.clock, 'now').mockImplementation(() => now);
  }

  test('a new release restarts only the supervisor programs whose files changed, in every agent, side by side', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { 'bin/agent-worker': 'worker 2' });
    switchTo('b');
    const calls = docker();
    const out = await reload.reload(c, new Plan(false), sleep, dir);
    expect(out.restarted).toEqual(['agent-omar', 'agent-sara']);
    expect(programs(calls, 'sara')).toEqual(['agent-worker']);
    expect(programs(calls, 'omar')).toEqual(['agent-worker']);
    expect(calls.restarted.some((r) => r.includes('c-agentlab-core-hub'))).toBe(false);
    expect(reload.recorded(c)['agent-sara/agent-worker']?.release).toBe('b');
    expect(reload.recorded(c)['agent-sara/accounts']?.release).toBe('a');
  });

  test('the Accounts app restarts when its files, or a package it uses, change; code mode only while it runs', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { [`${ENTRY}/accounts.ts`]: 'accounts(2);' });
    switchTo('b');
    const calls = docker();
    await reload.reload(c, new Plan(false), sleep, dir);
    expect(programs(calls, 'sara')).toEqual(['accounts']); // code-mode is stopped: it starts from the release when asked
    mock.restore();
    spyOn(util.clock, 'now').mockImplementation(() => now);
    agentRelease('c', { [`${ENTRY}/accounts.ts`]: 'accounts(3);' });
    switchTo('c');
    const running = docker({ running: ['code-mode'] });
    await reload.reload(c, new Plan(false), sleep, dir);
    expect(programs(running, 'sara')).toEqual(['accounts', 'code-mode']);
    // one restart each, asked together: a restart of several stops and starts them one after another
    const asked = running.restarted.filter((r) => r[0] === 'c-agentlab-agent-sara-agent');
    expect(asked.map((r) => r.slice(r.indexOf('restart')))).toEqual([
      ['restart', 'accounts'],
      ['restart', 'code-mode'],
    ]);
  });

  test('an agent whose container does not mount the releases yet keeps its own code and is left for its own update', async () => {
    const c = cfg();
    await first(c);
    agentRelease('b', { 'bin/agent-worker': 'worker 2' });
    switchTo('b');
    const calls = docker({ unmounted: ['agent-omar'] });
    const out = await reload.reload(c, new Plan(false), sleep, dir);
    expect(out.restarted).toEqual(['agent-sara']);
    expect(programs(calls, 'omar')).toEqual([]);
  });

  test('a release before the agents mount (layout 2) restarts services only', async () => {
    const c = cfg();
    release('a');
    switchTo('a');
    const calls = docker();
    const out = await reload.reload(c, new Plan(false), sleep, dir);
    expect(out.restarted).toEqual(['docket', 'gate', 'hub']);
    expect(calls.restarted.some((r) => r.includes('supervisorctl'))).toBe(false);
  });

  test('an agent recreated this run started on the release: recorded, not restarted', async () => {
    const c = cfg();
    agentRelease('a');
    switchTo('a');
    const calls = docker();
    deploy.DEPLOYED.add('agentlab-agent-sara');
    const out = await reload.reload(c, new Plan(false), sleep, dir);
    expect(out.recorded).toEqual(['agent-sara']);
    expect(programs(calls, 'sara')).toEqual([]);
    expect(programs(calls, 'omar').length).toBeGreaterThan(0); // never recorded: its programs restart once
  });
});

test('supervisorctl status is read into states and uptimes', () => {
  const seen = parseStatus(
    'accounts RUNNING pid 29, uptime 1:02:03\ncode-mode STOPPED Dec 08 05:14 PM\nbad FATAL Exited too quickly',
  );
  expect(seen['accounts']).toEqual({ state: 'RUNNING', uptime: 3723 });
  expect(seen['code-mode']?.state).toBe('STOPPED');
  expect(seen['bad']?.state).toBe('FATAL');
});
