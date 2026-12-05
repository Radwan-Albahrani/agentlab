// Safe updates: an update never deploys while heavy work runs (checks, builds, the dependency upgrade, a disk
// conversion, a storage scan, or the host short of memory), and a release that comes up unhealthy is rolled back to the
// last one that came up healthy. Its lifecycle is the machine below; update.json keeps its state and steps.
import { readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { writeFileAtomic } from '@agentlab/files';
import { replaceFile } from '@agentlab/files/safe';
import { basename, dirname, join } from 'node:path';
import { setup, transition } from 'xstate';
import type { Cluster } from './config.ts';
import * as deploy from './deploy.ts';
import * as health from './health.ts';
import * as install from './install.ts';
import * as lock from './lock.ts';
import * as render from './render.ts';
import { clock, exists, Failed, run, say, type Sleep } from './util.ts';

export type UpdateState =
  | 'checking'
  | 'waiting'
  | 'deploying'
  | 'verifying'
  | 'rollingBack'
  | 'done'
  | 'held'
  | 'refused'
  | 'postponed'
  | 'rolledBack'
  | 'failed';

export type UpdateEvent =
  | { type: 'clear' } // no heavy work (or --force)
  | { type: 'heavy' } // heavy work runs: a scheduled update waits for it
  | { type: 'refuse' } // heavy work runs and a person started it without --force
  | { type: 'gaveUp' } // still heavy at the end of the wait: the next run tries again
  | { type: 'held' } // HEAD's release is one an earlier update rolled back
  | { type: 'deployed' }
  | { type: 'healthy' }
  | { type: 'unhealthy' } // apply, the agents or the services did not come up
  | { type: 'rolledBack' }
  | { type: 'rollbackFailed' }; // nothing to go back to, or going back failed too

export const updateMachine = setup({ types: { events: {} as UpdateEvent } }).createMachine({
  id: 'agentlab-update',
  initial: 'checking',
  states: {
    checking: {
      on: { clear: 'deploying', heavy: 'waiting', refuse: 'refused', held: 'held' },
    },
    waiting: { on: { clear: 'deploying', gaveUp: 'postponed' } },
    deploying: { on: { deployed: 'verifying', unhealthy: 'rollingBack' } },
    verifying: { on: { healthy: 'done', unhealthy: 'rollingBack' } },
    rollingBack: { on: { rolledBack: 'rolledBack', rollbackFailed: 'failed' } },
    done: { type: 'final' },
    held: { type: 'final' },
    refused: { type: 'final' },
    postponed: { type: 'final' },
    rolledBack: { type: 'final' },
    failed: { type: 'final' },
  },
});

export interface Step {
  state: UpdateState;
  at: number; // epoch s
  why: string;
}

// One move of the machine; a move it doesn't list throws (a bug).
export function next(from: UpdateState, event: UpdateEvent): UpdateState {
  const [snap] = transition(updateMachine, updateMachine.resolveState({ value: from, context: {} }), event);
  const to = snap.value;
  if (to === from) throw new Failed(`update: ${event.type} is not a move from ${from}`);
  return to;
}

// An update's way through the machine, saved (with every step) each time it moves.
export class Progress {
  state: UpdateState = 'checking';
  readonly steps: Step[] = [{ state: 'checking', at: clock.now(), why: '' }];
  private readonly save: (p: Progress) => void;

  constructor(save: (p: Progress) => void = () => undefined) {
    this.save = save;
  }

  send(event: UpdateEvent, why = ''): UpdateState {
    this.state = next(this.state, event);
    this.steps.push({ state: this.state, at: clock.now(), why });
    this.save(this);
    return this.state;
  }
}

// --- Heavy work ---------------------------------------------------------------------------------------------------

export const POOL = '/sys/fs/cgroup/agentlab.slice';
export const PRESSURE_SOME = 20; // % of the last 10 s some task waited for memory
export const AVAILABLE_MIN = 10; // % of memory available
export const HEAVY_WAIT_S = 2 * 3600; // a scheduled update waits this long for heavy work, then tries the next run
export const HEAVY_EVERY_S = 300;
// agentlab's transient units: host jobs (agentctl runs, the deps upgrade), disk conversions, the storage scan, and
// systemd-run's own names (the dependency checks' sandboxes)
const HEAVY_UNIT = /^(agentlab-job-|agentlab-convert-|agentlab-watch-scan|run-u?\d*)/;

function text(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

// The unit this process runs in (an update started by the host queue runs in its own job unit), '' when none.
export function ownUnit(cgroup: string = text('/proc/self/cgroup')): string {
  const path =
    cgroup
      .split('\n')
      .find((l) => l.startsWith('0::'))
      ?.slice(3) ?? '';
  return path.split('/').findLast((p) => p.endsWith('.service') || p.endsWith('.scope')) ?? '';
}

export const probe = {
  checkContainers: (): string[] => {
    const [rc, out] = run(['docker', 'ps', '--filter', 'label=agentlab.check=1', '--format', '{{.Names}}'], {
      check: false,
    });
    return rc === 0 ? out.split(/\s+/).filter(Boolean) : [];
  },
  poolUnits: (): string[] => {
    try {
      return readdirSync(POOL).filter((n) => n.endsWith('.service') || n.endsWith('.scope'));
    } catch {
      return [];
    }
  },
  pressure: (): string => text('/proc/pressure/memory'),
  meminfo: (): string => text('/proc/meminfo'),
  self: (): string => ownUnit(),
};

export function memoryShort(pressure: string, meminfo: string): string {
  const some = Number(/^some avg10=([\d.]+)/m.exec(pressure)?.[1] ?? 0);
  const total = Number(/^MemTotal:\s+(\d+)/m.exec(meminfo)?.[1] ?? 0);
  const available = Number(/^MemAvailable:\s+(\d+)/m.exec(meminfo)?.[1] ?? total);
  const pct = total ? Math.round((available / total) * 100) : 100;
  if (some >= PRESSURE_SOME) return `memory pressure ${some}% (over ${PRESSURE_SOME}%)`;
  if (pct < AVAILABLE_MIN) return `only ${pct}% of memory available (under ${AVAILABLE_MIN}%)`;
  return '';
}

// What heavy work runs now, one phrase each; none: an update may deploy.
export function heavyWork(): string[] {
  const out: string[] = [];
  const checks = probe.checkContainers();
  if (checks.length) out.push(`${checks.length} check container${checks.length > 1 ? 's' : ''} (${checks.join(', ')})`);
  const self = probe.self();
  const units = probe.poolUnits().filter((u) => u !== self && HEAVY_UNIT.test(u));
  if (units.length) out.push(`agentlab jobs ${units.join(', ')}`);
  const memory = memoryShort(probe.pressure(), probe.meminfo());
  if (memory) out.push(memory);
  return out;
}

export interface GuardOptions {
  scheduled: boolean;
  force: boolean;
  sleep?: Sleep | undefined;
  now?: () => number;
}

// Before an update deploys: clear, or the machine moved to waiting and then on (clear or postponed), or refused.
export async function guard(p: Progress, opts: GuardOptions): Promise<UpdateState> {
  const sleep = opts.sleep ?? clock.sleep;
  const now = opts.now ?? clock.now;
  let heavy = heavyWork();
  if (opts.force && heavy.length) say(`  --force: deploying although ${heavy.join('; ')}`);
  if (opts.force || !heavy.length) return p.send({ type: 'clear' }, opts.force ? 'forced' : '');
  const why = heavy.join('; ');
  if (!opts.scheduled) return p.send({ type: 'refuse' }, why);
  p.send({ type: 'heavy' }, why);
  const deadline = now() + HEAVY_WAIT_S;
  for (;;) {
    say(`  heavy work is running (${heavy.join('; ')}): the update waits, next look in ${HEAVY_EVERY_S / 60} min`);
    if (now() >= deadline) return p.send({ type: 'gaveUp' }, heavy.join('; '));
    await sleep(HEAVY_EVERY_S);
    heavy = heavyWork();
    if (!heavy.length) return p.send({ type: 'clear' }, 'the heavy work ended');
  }
}

// --- Releases: last good, held, rollback ------------------------------------------------------------------------

export const releases = { dir: process.env['AGENTLAB_RELEASES'] ?? dirname(install.RELEASE) };
export const GOOD = 'good'; // a link to the release that last came up healthy
export const HELD = 'held'; // the release name an update rolled back: the launcher runs current instead of rebuilding it

function link(name: string): string | null {
  try {
    return readlinkSync(join(releases.dir, name));
  } catch {
    return null;
  }
}

// The release `current` points at, by name ('' when there is none).
export function currentRelease(): string {
  try {
    return basename(realpathSync(join(releases.dir, 'current')));
  } catch {
    return '';
  }
}

export function goodRelease(): string | null {
  const name = link(GOOD);
  return name && exists(join(releases.dir, name, '.built')) ? name : null;
}

export function heldRelease(): string {
  return text(join(releases.dir, HELD)).trim();
}

function relink(name: string, target: string): void {
  const tmp = join(releases.dir, `${name}.new`);
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  replaceFile(tmp, join(releases.dir, name));
}

// The current release came up healthy: it is the one a later rollback goes back to.
export function markGood(): string {
  const name = currentRelease();
  if (!name) return '';
  if (link(GOOD) !== name) relink(GOOD, name);
  if (heldRelease() && heldRelease() !== name) rmSync(join(releases.dir, HELD), { force: true });
  return name;
}

// Where a rollback goes: the last good release, else the one this update started from; null when neither is there
// or it is the release that failed.
export function rollbackTarget(from: string | undefined = process.env['AGENTLAB_RELEASE_FROM']): string | null {
  const bad = currentRelease();
  const target = goodRelease() ?? (from && exists(join(releases.dir, from, '.built')) ? from : null);
  return target && target !== bad ? target : null;
}

export const rollbackRun = {
  // agentctl apply as the release `name` runs it, its own code on the host's Bun
  apply: (name: string, configPath: string): [number, string] =>
    run(
      [install.BUN, join(releases.dir, name, 'apps', 'agentctl', 'src', 'main.ts'), 'apply', '--config', configPath],
      {
        check: false,
        capture: false,
      },
    ),
};

// `current` back to the last good release, the failed one held (the launcher won't rebuild it until HEAD moves on),
// and the good release's apply, so the stacks and host units are its again. The release gone back to, or why not.
export function rollBack(configPath: string): { to: string; error: string } {
  const bad = currentRelease();
  const to = rollbackTarget();
  if (!to) return { to: '', error: 'no earlier healthy release to go back to' };
  relink('current', to);
  writeHeld(bad);
  say(`  rolling back: release ${bad} -> ${to}, applying it`);
  lock.letGo(); // the apply below takes the change lock itself
  const [rc] = rollbackRun.apply(to, configPath);
  return { to, error: rc ? `apply of ${to} failed (exit ${rc})` : '' };
}

function writeHeld(name: string): void {
  writeFileAtomic(join(releases.dir, HELD), `${name}\n`);
}

// --- After the deploy ---------------------------------------------------------------------------------------------

export const SETTLE_S = 30;

// '' when the host units run and every service of the core and Docket stacks is up; else what isn't.
export async function servicesDown(cfg: Cluster, sleep: Sleep = clock.sleep): Promise<string> {
  await sleep(SETTLE_S);
  const down: string[] = [];
  for (const unit of ['agentlab-watch.service', 'agentlab-throttle.service', 'agentlab-queue.service']) {
    if (run(['systemctl', 'is-active', '-q', unit], { check: false })[0] !== 0) down.push(`${unit} not active`);
  }
  const stacks: [string, string[]][] = [
    ['agentlab-core', Object.keys(render.core(cfg).services)],
    [render.DOCKET_STACK, Object.keys(render.docket(cfg)['services'] ?? {})],
  ];
  for (const [stack, services] of stacks) {
    if (!deploy.containers(cfg, stack).length && !deploy.deployedThisRun(stack)) continue; // never deployed here
    for (const s of services) {
      const [st, detail] = health.serviceState(cfg, stack, s);
      if (!['running', 'healthy', 'starting'].includes(st))
        down.push(`${stack}/${s} ${st}${detail ? ` (${detail})` : ''}`);
    }
  }
  return down.join('; ');
}
