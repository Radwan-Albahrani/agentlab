// Code deploys in place: each service's key in a release, the restarts a new release needs, and what a failed one leaves.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as deploy from '#agentctl/src/deploy.ts';
import * as reload from '#agentctl/src/reload.ts';
import * as util from '#agentctl/src/util.ts';
import { Failed, Plan } from '#agentctl/src/util.ts';
import { BASE, quiet, resolve, tempDir } from '../../support/helpers.ts';

let dir = '';
let done: () => void = () => undefined;
let now = 1000;

// A release folder of a small workspace: gate, hub and docket over one shared package; `mounted` writes its marker.
function release(name: string, edits: Record<string, string> = {}, mounted = true): void {
  const files: Record<string, string> = {
    'package.json': '{"workspaces":["apps/*","packages/*"]}',
    'bun.lock': 'lock',
    'bunfig.toml': '',
    'packages/log/package.json': '{"name":"@agentlab/log"}',
    'packages/log/src/index.ts': 'log',
    'apps/gate/package.json': '{"name":"@agentlab/gate","dependencies":{"@agentlab/log":"workspace:*"}}',
    'apps/gate/src/main.ts': 'gate',
    'apps/hub/package.json': '{"name":"@agentlab/hub","dependencies":{"@agentlab/log":"workspace:*"}}',
    'apps/hub/src/main.ts': 'hub',
    'apps/docket/package.json': '{"name":"@agentlab/docket-service"}',
    'apps/docket/src/main.ts': 'docket',
    'apps/channels/package.json': '{"name":"@agentlab/channels"}',
    'apps/channels/src/main.ts': 'channels',
    ...edits,
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, rel, '..'), { recursive: true });
    writeFileSync(join(dir, name, rel), text);
  }
  if (mounted) writeFileSync(join(dir, name, '.layout'), '2\n');
}

function switchTo(name: string): void {
  rmSync(join(dir, 'current'), { force: true });
  symlinkSync(name, join(dir, 'current'));
}

// The host as reload reads it: running containers per stack service, their health, and the restarts asked of Docker.
function docker(opts: { unhealthy?: string[]; down?: string[] } = {}): { restarted: string[][] } {
  const calls = { restarted: [] as string[][] };
  const state = JSON.stringify({ Running: true, Restarting: false, StartedAt: 't', Health: { Status: 'healthy' } });
  spyOn(deploy, 'containers').mockImplementation((_cfg, stack, service) =>
    opts.down?.includes(`${stack}/${service}`) ? [] : [`c-${stack}-${service ?? ''}`],
  );
  spyOn(util, 'run').mockImplementation((cmd) => {
    if (cmd[1] !== 'inspect') return [0, ''];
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
    release('b', { 'apps/hub/src/main.ts': 'hub 2' });
    release('c', { 'apps/docket/src/other.ts': 'x' });
    release('d', { 'bun.lock': 'lock 2' });
    const key = (name: string, id: string, runs: string[]): string => reload.codeKey(join(dir, name), { id, runs });
    expect(key('b', 'hub', ['apps/hub'])).not.toBe(key('a', 'hub', ['apps/hub']));
    expect(key('b', 'gate', ['apps/gate'])).toBe(key('a', 'gate', ['apps/gate']));
    expect(key('c', 'docket', ['apps/docket'])).not.toBe(key('a', 'docket', ['apps/docket']));
    for (const [id, runs] of [
      ['gate', ['apps/gate']],
      ['hub', ['apps/hub']],
    ] as const) {
      expect(key('d', id, [...runs])).not.toBe(key('a', id, [...runs]));
    }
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
    release('b', { 'apps/hub/src/main.ts': 'hub 2' });
    switchTo('b');
    const calls = docker();
    const out = await reload.reload(c, new Plan(false), sleep, dir);
    expect(out.restarted).toEqual(['hub']);
    expect(calls.restarted).toEqual([['c-agentlab-core-hub']]);
    expect(out.containers).toEqual(['c-agentlab-core-hub']);
    expect(reload.recorded(c)['hub']?.release).toBe('b');
    expect(reload.recorded(c)['gate']?.release).toBe('a');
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
    release('b', { 'packages/log/src/index.ts': 'log 2' });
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
    release('old', {}, false);
    switchTo('old');
    const calls = docker();
    const out = await reload.reload(cfg(), new Plan(false), sleep, dir);
    expect(out).toEqual({ restarted: [], recorded: [], containers: [] });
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
    release('b', { 'apps/hub/src/main.ts': 'hub 2' });
    switchTo('b');
    docker();
    await reload.reload(c, new Plan(false), sleep, dir);
    expect(readFileSync(join(dir, '.inuse'), 'utf8')).toBe('a\nb\n');
  });
});
