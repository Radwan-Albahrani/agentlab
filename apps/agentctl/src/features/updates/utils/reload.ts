// A code deploy without recreating a container: the releases folder is mounted into each service (compose.ts), so after
// the launcher has switched `current`, a restart of the service's process is all its new code needs. Each unit (a
// service of ours) has a key, a hash of the files it runs in the release; code.json records the key each unit last
// started with, and `run` restarts exactly the units whose key moved, side by side, each behind a health gate of its
// own. A unit whose container this run recreated already started on the current release and is only recorded.
import { basename, join } from 'node:path';
import { realpathSync } from 'node:fs';
import { channels, deploy, release, render } from '../../stacks/index.ts';
import type { Cluster } from '../../../utils/config.ts';
import { agentJobs } from './agentreload.ts';
import { codeKey, READY_S, STEADY_S, WORKSPACE_FILES, type Job, type Part, type Runs } from './codekey.ts';
import { progress } from '../../../utils/steps.ts';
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
} from '../../../utils/util.ts';

export { codeKey, READY_S, STEADY_S, WORKSPACE_FILES, type Job, type Part };

export interface Unit extends Runs {
  id: string; // what code.json calls it: hub, gate, docket, channels-<person>
  stack: string;
  service: string;
}

// The services of ours that run from the release. Docket and the hub are always there, a channels service per person.
export function units(cfg: Cluster): Unit[] {
  return [
    { id: 'gate', stack: 'agentlab-core', service: 'gate', entry: release.entry('gate'), reads: [] },
    {
      id: 'hub',
      stack: 'agentlab-core',
      service: 'hub',
      entry: release.entry('hub'),
      reads: [release.migrations('hub'), release.STATIC], // the web app's bundle is served from the release
    },
    {
      id: 'docket',
      stack: render.DOCKET_STACK,
      service: 'docket',
      entry: release.entry('docket'),
      reads: [release.migrations('docket')],
    },
    ...channels.people(cfg).map((who) => ({
      id: `channels-${who}`,
      stack: channels.stackName(who),
      service: 'channels',
      entry: release.entry('channels'),
      reads: [release.migrations('channels')],
    })),
  ];
}

// The host's own programs, systemd units that run from `current` (the queue runs the host's Valkey, not our code): the
// watcher and the throttle both run the host entry, so one key stands for both, recorded in code.json as `host`.
export const HOST_UNITS = ['agentlab-watch.service', 'agentlab-throttle.service'];
const HOST: Runs = { id: 'host', entry: release.entry('host'), reads: [] };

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

export type Action = 'restart' | 'record' | 'current' | 'down' | 'stale';

// The jobs of a release: the services of ours that run from it and, when it holds their commands, the agents.
export function jobs(cfg: Cluster, dir: string): Job[] {
  const services = units(cfg).map((u): Job => ({
    id: u.id,
    stack: u.stack,
    parts: [{ id: u.id, key: codeKey(dir, u) }],
    containers: () => deploy.containers(cfg, u.stack, u.service),
    runsRelease: () => true,
    restart: (_parts, sleep) => restart(cfg, u, sleep),
  }));
  return [...services, ...(release.agentsMounted(dir) ? agentJobs(cfg, dir) : [])];
}

// What each job needs: restart (a key moved), record (its container started on this release this run), current
// (nothing), down (no running container: nothing to restart; a stopped one stays stopped), stale (its container does not
// mount the releases yet: its own update brings it).
export function needs(
  cfg: Cluster,
  dir: string,
  known: Record<string, Started>,
): { job: Job; action: Action; parts: Part[] }[] {
  return jobs(cfg, dir).map((job) => {
    if (!job.containers().length) return { job, action: 'down', parts: [] };
    if (!job.runsRelease()) return { job, action: 'stale', parts: [] };
    if (deploy.deployedThisRun(job.stack)) return { job, action: 'record', parts: job.parts };
    const moved = job.parts.filter((p) => known[p.id]?.key !== p.key);
    return { job, action: moved.length ? 'restart' : 'current', parts: moved };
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

// The host units that run now whose code moved since they started (what code.json recorded; none recorded counts as
// moved), restarted in place; each restart waits for systemd to say the unit started. Records the key; the units that
// are not running start on the current release whenever they start, so they are only recorded.
export async function reloadHost(cfg: Cluster, plan: Plan, dir: string): Promise<string[]> {
  const key = codeKey(dir, HOST);
  if (recorded(cfg)[HOST.id]?.key === key) return [];
  const restarted: string[] = [];
  for (const unit of HOST_UNITS) {
    if (runCommand(['systemctl', 'is-active', '-q', unit], { check: false })[0] !== 0) continue;
    await plan.do(`restart ${unit} onto its new code`, ['systemctl', 'restart', unit]);
    restarted.push(unit);
  }
  if (!plan.dry) {
    const now = recorded(cfg);
    now[HOST.id] = { key, release: basename(dir) };
    writeJson(recordPath(cfg), now, 2);
  }
  return restarted;
}

export interface Reloaded {
  host: string[]; // the host units restarted (the watcher, the throttle)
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
  const out: Reloaded = { host: [], restarted: [], recorded: [], containers: [] };
  const current = currentRelease(join(releases, 'current'));
  if (!current) throw new Failed(`${join(releases, 'current')} is not there: the launcher builds the release first`);
  if (!release.mounted(current.dir)) {
    say(`  release ${current.name} was built before releases were mounted: nothing to restart in place`);
    return out;
  }
  out.host = await reloadHost(cfg, plan, current.dir); // before `known` is read: it rewrites code.json
  const known = recorded(cfg);
  const todo = needs(cfg, current.dir, known);
  const going = todo.filter((t) => t.action === 'restart');
  if (plan.dry) {
    for (const t of going) await plan.do(`restart ${t.job.id} onto release ${current.name}`);
    return out;
  }
  const now: Record<string, Started> = { ...known };
  for (const t of todo) {
    if (t.action !== 'record') continue;
    for (const p of t.parts) now[p.id] = { key: p.key, release: current.name };
    out.recorded.push(t.job.id);
  }
  // what a part started with is unknown from here until it is healthy: one that fails is restarted again by the next
  // reload, a rollback's among them
  for (const t of going) for (const p of t.parts) delete now[p.id];
  writeJson(recordPath(cfg), now, 2);
  const failures: string[] = [];
  const names = going.map((t) => t.job.id).join(', ');
  let done = 0;
  if (going.length) progress({ done, total: going.length, item: names });
  await Promise.all(
    going.map(async ({ job, parts }) => {
      const began = clock.monotonic();
      const why = await job.restart(parts, sleep);
      const took = clock.monotonic() - began;
      done++;
      progress({ done, total: going.length, item: names });
      if (why) {
        failures.push(why);
        return;
      }
      for (const p of parts) now[p.id] = { key: p.key, release: current.name };
      out.restarted.push(job.id);
      out.containers.push(...job.containers());
      // an agent's parts are its programs (agent-<id>/<program>): say which moved
      const programs = parts.filter((p) => p.id !== job.id).map((p) => p.id.slice(job.id.length + 1));
      say(`  ${job.id} restarted on release ${current.name} (${[...programs, `${took.toFixed(1)}s`].join(', ')})`);
    }),
  );
  writeJson(recordPath(cfg), now, 2);
  keepReleases(cfg, current.name, releases);
  if (failures.length) throw new Failed(failures.join('; '));
  out.restarted.sort();
  return out;
}
