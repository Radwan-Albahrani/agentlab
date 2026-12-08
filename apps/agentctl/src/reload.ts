// A code deploy without recreating a container: the releases folder is mounted into each service (compose.ts), so after
// the launcher has switched `current`, a restart of the service's process is all its new code needs. Each unit (a
// service of ours) has a key, a hash of the files it runs in the release; code.json records the key each unit last
// started with, and `run` restarts exactly the units whose key moved, side by side, each behind a health gate of its
// own. A unit whose container this run recreated already started on the current release and is only recorded.
import { basename, join } from 'node:path';
import { realpathSync } from 'node:fs';
import * as channels from './channels.ts';
import type { Cluster } from './config.ts';
import * as deploy from './deploy.ts';
import { memberDirs } from './images.ts';
import * as release from './release.ts';
import * as render from './render.ts';
import { progress } from './steps.ts';
import { hashTree } from './treehash.ts';
import {
  clock,
  Failed,
  isObject,
  loadObject,
  type Plan,
  run as runCommand,
  runAsync,
  say,
  type Sleep,
  writeAtomic,
  writeJson,
} from './util.ts';

export const READY_S = 90; // a restarted unit has this long to come up healthy
export const STEADY_S = 3; // and must stay up this long, with no restart of its own
export const WORKSPACE_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];

export interface Unit {
  id: string; // what code.json calls it: hub, gate, docket, channels-<person>
  stack: string;
  service: string;
  runs: string[]; // the workspace members it runs
}

// The services of ours that run from the release. Docket and the hub are always there, a channels service per person.
export function units(cfg: Cluster): Unit[] {
  return [
    { id: 'gate', stack: 'agentlab-core', service: 'gate', runs: ['apps/gate'] },
    { id: 'hub', stack: 'agentlab-core', service: 'hub', runs: ['apps/hub'] },
    { id: 'docket', stack: render.DOCKET_STACK, service: 'docket', runs: ['apps/docket'] },
    ...channels.people(cfg).map((who) => ({
      id: `channels-${who}`,
      stack: channels.stackName(who),
      service: 'channels',
      runs: ['apps/channels'],
    })),
  ];
}

// The key of what `unit` runs in the release folder `dir`: the install's files, the members it runs and every member
// they depend on (the hub's web app is under apps/hub/static).
export function codeKey(dir: string, unit: Pick<Unit, 'id' | 'runs'>): string {
  return hashTree(dir, [...WORKSPACE_FILES, ...memberDirs(dir, unit.runs)], unit.id);
}

export interface Started {
  key: string;
  release: string; // the release folder it started from
}

export const recordPath = (cfg: Cluster): string => join(cfg.data, 'state', 'code.json');

export function recorded(cfg: Cluster): Record<string, Started> {
  const out: Record<string, Started> = {};
  for (const [id, v] of Object.entries(loadObject(recordPath(cfg)))) {
    if (isObject(v) && typeof v['key'] === 'string' && typeof v['release'] === 'string') {
      out[id] = { key: v['key'], release: v['release'] };
    }
  }
  return out;
}

// The releases some unit loaded its code from, one name a line: the launcher never removes them (cli/agentctl), since
// a process that kept running holds its release's files.
export function keepReleases(cfg: Cluster, current: string, dir: string = release.DIR): void {
  const names = new Set([current, ...Object.values(recorded(cfg)).map((s) => s.release)]);
  writeAtomic(join(dir, '.inuse'), `${[...names].sort().join('\n')}\n`);
}

// The release folder `current` names, by its real path and its name; null when there is none.
export function currentRelease(link: string = release.CURRENT): { dir: string; name: string } | null {
  try {
    const dir = realpathSync(link);
    return { dir, name: basename(dir) };
  } catch {
    return null;
  }
}

export type Action = 'restart' | 'record' | 'current' | 'down';

// What each unit needs: restart (its key moved), record (its container started on this release this run), current
// (nothing), down (no running container: nothing to restart; a stopped one stays stopped).
export function needs(cfg: Cluster, dir: string, known: Record<string, Started>): [Unit, Action, string][] {
  return units(cfg).map((u): [Unit, Action, string] => {
    const key = codeKey(dir, u);
    if (!deploy.containers(cfg, u.stack, u.service).length) return [u, 'down', key];
    if (deploy.deployedThisRun(u.stack)) return [u, 'record', key];
    return [u, known[u.id]?.key === key ? 'current' : 'restart', key];
  });
}

interface State {
  Running?: boolean;
  Restarting?: boolean;
  StartedAt?: string;
  Health?: { Status?: string };
}

function stateOf(id: string): State | null {
  const [rc, out] = runCommand(['docker', 'inspect', '-f', '{{json .State}}', id], { check: false });
  if (rc) return null;
  try {
    return JSON.parse(out) as State;
  } catch {
    return null;
  }
}

// '' once every container of the unit is healthy and has stayed so for STEADY_S without restarting itself; else why not.
export async function ready(
  cfg: Cluster,
  unit: Unit,
  sleep: Sleep = clock.sleep,
  now: () => number = clock.now,
): Promise<string> {
  const deadline = now() + READY_S;
  let steadySince: number | null = null;
  let started = '';
  let why = 'no container';
  for (;;) {
    const ids = deploy.containers(cfg, unit.stack, unit.service, true);
    const seen = ids.map(stateOf);
    const first = seen[0];
    if (ids.length && seen.every((s) => s?.Running && !s.Restarting && s.Health?.Status === 'healthy')) {
      // a restart of its own (a crash loop) shows as a new start time
      const at = seen.map((s) => s?.StartedAt).join(',');
      if (started !== at) steadySince = null;
      started = at;
      steadySince ??= now();
      if (now() - steadySince >= STEADY_S) return '';
      why = 'healthy, not steady yet';
    } else {
      steadySince = null;
      why = first
        ? first.Restarting
          ? 'restarting'
          : first.Running
            ? (first.Health?.Status ?? 'running')
            : 'stopped'
        : 'no container';
    }
    if (now() >= deadline) return `${unit.id} was ${why} after ${READY_S} s: ${tail(cfg, unit)}`;
    await sleep(0.5);
  }
}

function tail(cfg: Cluster, unit: Unit): string {
  const id = deploy.containers(cfg, unit.stack, unit.service, true)[0];
  return id ? runCommand(['docker', 'logs', '--tail', '15', id], { check: false })[1].slice(-600) : 'no container';
}

// Restart the unit's container and wait for it: '' when it came up, else why not.
export async function restart(cfg: Cluster, unit: Unit, sleep: Sleep = clock.sleep): Promise<string> {
  const ids = deploy.containers(cfg, unit.stack, unit.service);
  const [rc, out] = await runAsync(['docker', 'restart', ...ids], { check: false, timeout: 180 });
  if (rc) return `docker restart ${unit.id} failed: ${out.slice(-300)}`;
  return await ready(cfg, unit, sleep);
}

export interface Reloaded {
  restarted: string[]; // the units restarted, healthy
  recorded: string[]; // the units that started on this release already
  containers: string[]; // the containers of those restarted, which have shown they stay up
}

// Bring every unit to the code of `current`: restart those whose key moved, side by side; the first failure's reason
// (after the others finished) is thrown, so the caller can go back to the release before. Units that came up are
// recorded either way.
export async function reload(
  cfg: Cluster,
  plan: Plan,
  sleep: Sleep = clock.sleep,
  releases: string = release.DIR,
): Promise<Reloaded> {
  const out: Reloaded = { restarted: [], recorded: [], containers: [] };
  const current = currentRelease(join(releases, 'current'));
  if (!current) throw new Failed(`${join(releases, 'current')} is not there: the launcher builds the release first`);
  if (!release.mounted(current.dir)) {
    say(`  release ${current.name} was built before releases were mounted: nothing to restart in place`);
    return out;
  }
  const known = recorded(cfg);
  const todo = needs(cfg, current.dir, known);
  const going = todo.filter(([, action]) => action === 'restart');
  if (plan.dry) {
    for (const [u] of going) await plan.do(`restart ${u.id} onto release ${current.name}`);
    return out;
  }
  const now: Record<string, Started> = { ...known };
  for (const [u, action, key] of todo) {
    if (action !== 'record') continue;
    now[u.id] = { key, release: current.name };
    out.recorded.push(u.id);
  }
  // what a unit started with is unknown from here until it is healthy: one that fails is restarted again by the next
  // reload, a rollback's among them
  for (const [u] of going) delete now[u.id];
  writeJson(recordPath(cfg), now, 2);
  const failures: string[] = [];
  let done = 0;
  if (going.length) progress({ done, total: going.length, item: going.map(([u]) => u.id).join(', ') });
  await Promise.all(
    going.map(async ([u, , key]) => {
      const why = await restart(cfg, u, sleep);
      done++;
      progress({ done, total: going.length, item: going.map(([x]) => x.id).join(', ') });
      if (why) {
        failures.push(why);
        return;
      }
      now[u.id] = { key, release: current.name };
      out.restarted.push(u.id);
      out.containers.push(...deploy.containers(cfg, u.stack, u.service));
      say(`  ${u.id} restarted on release ${current.name}`);
    }),
  );
  writeJson(recordPath(cfg), now, 2);
  keepReleases(cfg, current.name, releases);
  if (failures.length) throw new Failed(failures.join('; '));
  out.restarted.sort();
  return out;
}
