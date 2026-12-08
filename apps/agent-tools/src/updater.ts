// Keeps T3, Claude Code, Codex and the other CLIs current: every AGENTLAB_UPDATE_HOURS each moves to its newest
// release past the grace period, checked and rolled back on failure (tools.ts); T3 (and the account pool) restart onto
// a newer installed version only while no chat is running, and a T3 that doesn't answer after it goes back. Run as
// the agent-worker's `tools-update` job.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readJson, writeJsonAtomic } from '@agentlab/platform/files';
import { logger } from '@agentlab/platform/log';
import { readT3 } from '@agentlab/t3/db';
import { FEEDS, type Feeds } from '@agentlab/platform/releases';
import { z } from 'zod';
import { busy, DB } from './t3state.ts';
import { holdT3, STATE, TOOLS, updateAll, version, type Tool } from './tools.ts';

const HOME = homedir();
export const STAMP = join(HOME, '.config', 'agent', 'tools-updated');
export const WAITING = join(HOME, '.config', 'agent', 't3-update.json'); // read by the hub (through the summary)
export const WAITER = join(HOME, '.local', 'state', 'agent', 'tools', 'waiter.json');
export const POOL_VERSION = '/tmp/pool-version'; // written by the pool program as it starts
export const SUPERVISOR = ['supervisorctl', '-c', '/etc/agent-supervisord.conf'];

const log = logger('updater');

export interface Settings {
  hours: number; // between tools updates; 0 turns them off
  waitHours: number; // how long a new T3 waits behind a busy one before the cycle gives up on it
  onBusy: 'defer' | 'resume'; // then: wait for the next cycle, or restart anyway (T3 resumes cut-off turns)
}

export function settingsFrom(env: Record<string, string | undefined> = process.env): Settings {
  return {
    hours: Number(env['AGENTLAB_UPDATE_HOURS'] || 6),
    waitHours: Number(env['AGENTLAB_UPDATE_WAIT_HOURS'] || 4),
    onBusy: env['AGENTLAB_ON_BUSY'] === 'resume' ? 'resume' : 'defer',
  };
}

export interface Ran {
  code: number;
  stdout: string;
}
export type Exec = (cmd: readonly string[]) => Promise<Ran>;

export const exec: Exec = async (cmd) => {
  const proc = Bun.spawn([...cmd], { stdout: 'pipe', stderr: 'inherit', stdin: 'ignore' });
  const stdout = await new Response(proc.stdout).text();
  return { code: await proc.exited, stdout };
};

// Where a new version stands: a restart only from busy to idle; deferred to the next cycle after waitHours busy.
export type Aligned = 'current' | 'restarted' | 'busy' | 'unknown';
export type Step = Aligned | 'resumed' | 'deferred';

export function due(settings: Settings, now = Date.now() / 1000, stamp = STAMP): boolean {
  if (settings.hours <= 0) return false;
  try {
    return now - statSync(stamp).mtimeMs / 1000 >= settings.hours * 3600;
  } catch {
    return true;
  }
}

export async function updateTools(
  run: Exec = exec,
  stamp = STAMP,
  feeds: Feeds = FEEDS,
  tools: readonly Tool[] = TOOLS,
  state = STATE,
): Promise<void> {
  log.info('updating tools');
  const outcomes = await updateAll(run, feeds, tools, state);
  log.info(
    Object.entries(outcomes)
      .map(([k, o]) => `${k} ${o}`)
      .join(', '),
  );
  mkdirSync(dirname(stamp), { recursive: true });
  if (!existsSync(stamp)) writeFileSync(stamp, '');
  const now = new Date();
  utimesSync(stamp, now, now);
}

export { version };

export async function installedT3(run: Exec = exec): Promise<string> {
  const p = await run(['bash', '-lc', 't3 --version']);
  return p.code === 0 ? version(p.stdout) : '';
}

export async function processes(run: Exec = exec): Promise<string> {
  return (await run(['ps', '-eo', 'args'])).stdout;
}

// The running T3 server's version, from its binary's path; '' when not running.
export function runningT3(ps: string): string {
  const found = [...new Set([...ps.matchAll(/\/\.t3\/runtime\/versions\/(\d[\w.-]*)\//g)].map((m) => m[1] ?? ''))];
  return found.toSorted().at(-1) ?? '';
}

// No T3 run in progress. Unreadable (or no database) counts as busy.
export function idle(db = DB): boolean {
  try {
    return !readT3(db, busy);
  } catch {
    return false;
  }
}

const Waiting = z.object({ installed: z.string(), running: z.string(), since: z.number() });

// Records since when `want` waits behind `have`; the hub warns when that gets long. No `want` clears it.
export function noteWaiting(have: string, want: string, path = WAITING, now = Date.now() / 1000): void {
  if (!want) {
    rmSync(path, { force: true });
    return;
  }
  let old: z.infer<typeof Waiting> | undefined;
  try {
    old = readJson(path, Waiting);
  } catch {
    old = undefined;
  }
  const since = old?.installed === want && old.since ? old.since : now;
  mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomic(path, { installed: want, running: have, since });
}

export async function alignT3(
  run: Exec,
  ps: string,
  db = DB,
  waiting = WAITING,
  state = STATE,
  sleep: (ms: number) => Promise<void> = Bun.sleep,
): Promise<Aligned> {
  const have = runningT3(ps);
  const want = await installedT3(run);
  if (!have || !want) return 'unknown';
  if (have === want) {
    noteWaiting('', '', waiting);
    return 'current';
  }
  if (!idle(db)) {
    log.info(`T3 ${want} is installed but ${have} is running and a turn is in progress; trying again later`);
    noteWaiting(have, want, waiting);
    return 'busy';
  }
  log.info(`restarting T3 ${have} -> ${want} (idle)`);
  await run([...SUPERVISOR, 'restart', 't3']);
  noteWaiting('', '', waiting);
  if (!(await t3Answers(run, sleep))) {
    log.warn(`T3 ${want} does not answer after the restart; going back to ${have} and holding ${want}`);
    await holdT3(run, want, have, state);
    await run([...SUPERVISOR, 'restart', 't3']);
  }
  return 'restarted';
}

// T3's server answers on its port within a minute of a restart.
export async function t3Answers(run: Exec, sleep: (ms: number) => Promise<void> = Bun.sleep): Promise<boolean> {
  for (let i = 0; i < 12; i++) {
    if ((await run(['curl', '-fs', '-o', '/dev/null', 'http://localhost:3773/'])).code === 0) return true;
    await sleep(5000);
  }
  return false;
}

// Restarts t3 mid-turn; T3 resumes cut-off turns itself, so nothing is sent to them.
export async function resumeT3(run: Exec, waiting = WAITING): Promise<void> {
  log.info('restarting T3 although a turn is running; T3 resumes it after the restart');
  await run([...SUPERVISOR, 'restart', 't3']);
  noteWaiting('', '', waiting);
}

// Restarts a running account pool onto a newer TeamClaude while idle (a restart cuts requests in flight).
export async function alignPool(run: Exec = exec, db = DB, started = POOL_VERSION): Promise<Aligned> {
  let have: string;
  try {
    have = version(readFileSync(started, 'utf8'));
  } catch {
    return 'unknown'; // not running
  }
  const p = await run(['bash', '-lc', 'teamclaude --version']);
  const want = p.code === 0 ? version(p.stdout) : '';
  if (!have || !want || have === want) return have && have === want ? 'current' : 'unknown';
  if (!idle(db)) return 'busy';
  log.info(`restarting the account pool ${have} -> ${want} (idle)`);
  await run([...SUPERVISOR, 'restart', 'pool']);
  return 'restarted';
}

const WaiterState = z.object({ since: z.number().nullable(), until: z.number() });
type WaiterState = z.infer<typeof WaiterState>;

// Waits for T3 to be idle before moving it to a new version; kept on disk, since each check is a job of its own.
export class Waiter {
  private readonly path: string;
  private readonly clock: () => number;
  private readonly settings: Settings;

  constructor(settings: Settings, path = WAITER, clock: () => number = () => Date.now() / 1000) {
    this.settings = settings;
    this.path = path;
    this.clock = clock;
  }

  private load(): WaiterState {
    try {
      return readJson(this.path, WaiterState) ?? { since: null, until: 0 };
    } catch {
      return { since: null, until: 0 };
    }
  }

  private save(state: WaiterState): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeJsonAtomic(this.path, state);
  }

  async step(run: Exec, ps: string, db = DB, waiting = WAITING): Promise<Step> {
    const state = this.load();
    if (this.clock() < state.until) return 'deferred';
    const aligned = await alignT3(run, ps, db, waiting);
    if (aligned !== 'busy') {
      this.save({ ...state, since: null });
      return aligned;
    }
    const since = state.since ?? this.clock();
    if (this.clock() - since < this.settings.waitHours * 3600) {
      this.save({ ...state, since });
      return 'busy';
    }
    if (this.settings.onBusy === 'resume') {
      await resumeT3(run, waiting);
      this.save({ ...state, since: null });
      return 'resumed';
    }
    log.info(`T3 busy for ${this.settings.waitHours} h; the new version waits for the next cycle`);
    this.save({ since: null, until: this.clock() + Math.max(this.settings.hours, 1) * 3600 });
    return 'deferred';
  }
}

// One check: update the tools when due, then move T3 and the pool onto what is installed.
export async function check(settings: Settings, run: Exec = exec, waiter = new Waiter(settings)): Promise<Step> {
  if (due(settings)) await updateTools(run);
  const state = await waiter.step(run, await processes(run));
  await alignPool(run);
  return state;
}
