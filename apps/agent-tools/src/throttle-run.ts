// agent-throttle-run <tool> <real tool> <args...>: runs one heavy command (a build, a test run, an install) the throttle
// shim sent here, once the host's broker says go, and reports its peak memory so the broker learns it; when the broker
// refuses it (the disk budget is full) it fails with the broker's reason. Without a live broker it waits until this
// agent's own memory has room. Runs the command at nice 19, so T3 (nice 10) comes first.
import { existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { writeJsonAtomic } from '@agentlab/platform/files';
import {
  BROKER_FRESH_S,
  BrokerAlive,
  SPOOL_DIR,
  SpoolRefused,
  SpoolSettings,
  spoolFiles,
} from '@agentlab/platform/requests/spool';
import type { z } from 'zod';

export const DEFAULT_MAX_WAIT_S = 480;
const FALLBACK_ESTIMATE_MB = 1500;
const LOCAL_HEADROOM_MB = 1024;
const DAEMON_TOOLS = new Set(['docker']); // their work runs in a daemon outside the measured tree: don't learn from them
const MB = 2 ** 20;

export interface Options {
  spool: string;
  cwd: string;
  cgroup: string; // this agent's cgroup folder
  proc: string;
  now: () => number; // epoch seconds
  sleep: (ms: number) => Promise<void>;
}

export function defaults(): Options {
  return {
    spool: join(homedir(), SPOOL_DIR),
    cwd: process.cwd(),
    cgroup: '/sys/fs/cgroup',
    proc: '/proc',
    now: () => Date.now() / 1000,
    sleep: (ms) => Bun.sleep(ms),
  };
}

function readJson<S extends z.ZodType>(path: string, schema: S): z.output<S> | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

// The repository the command runs in (its folder's name), or the folder itself.
export function project(cwd: string): string {
  let d = cwd;
  while (d !== '/' && d !== dirname(d)) {
    if (existsSync(join(d, '.git'))) return basename(d);
    d = dirname(d);
  }
  return basename(cwd);
}

// [what the broker learns peaks under, the label the owner sees]
export function describe(tool: string, args: readonly string[], cwd: string): [string, string] {
  const command = [tool, ...args.filter((a) => !a.startsWith('-')).slice(0, 2)].join(' ');
  return [`${command} @ ${project(cwd)}`, `${command} · ${project(cwd)}`];
}

function brokerAlive(o: Options): boolean {
  return o.now() - (readJson(join(o.spool, spoolFiles.alive), BrokerAlive)?.at ?? 0) < BROKER_FRESH_S;
}

// Memory left under this agent's own limit (file cache counts as free); as good as unlimited when unknown.
export function ownRoomMb(cgroup: string): number {
  try {
    const limit = readFileSync(join(cgroup, 'memory.max'), 'utf8').trim();
    const current = Number(readFileSync(join(cgroup, 'memory.current'), 'utf8'));
    const stat = new Map(
      readFileSync(join(cgroup, 'memory.stat'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(' ') as [string, string]),
    );
    if (!/^\d+$/.test(limit) || Number.isNaN(current)) return 1e6;
    return Math.floor((Number(limit) - current + Number(stat.get('file') ?? 0)) / MB);
  } catch {
    return 1e6;
  }
}

async function waitLocally(o: Options, deadline: number): Promise<void> {
  while (o.now() < deadline && ownRoomMb(o.cgroup) - LOCAL_HEADROOM_MB < FALLBACK_ESTIMATE_MB) await o.sleep(2000);
}

async function waitForBroker(o: Options, id: string, deadline: number): Promise<void> {
  let lastTouch = 0;
  while (o.now() < deadline) {
    if (existsSync(join(o.spool, spoolFiles.go(id))) || existsSync(join(o.spool, spoolFiles.refused(id)))) return;
    if (!brokerAlive(o)) {
      await waitLocally(o, deadline);
      return;
    }
    if (o.now() - lastTouch > 5) {
      // the broker reaps jobs that stop touching
      const now = new Date();
      utimesSync(join(o.spool, spoolFiles.job(id)), now, now);
      lastTouch = o.now();
    }
    await o.sleep(500);
  }
}

// Waits for a go -> the broker's job id (undefined when the local check decided).
export async function admit(
  o: Options,
  tool: string,
  signature: string,
  label: string,
  deadline: number,
): Promise<string | undefined> {
  if (!brokerAlive(o)) {
    await waitLocally(o, deadline);
    return undefined;
  }
  const id = randomBytes(6).toString('hex');
  writeJsonAtomic(join(o.spool, spoolFiles.job(id)), { signature, tool, label, created: o.now() });
  await waitForBroker(o, id, deadline);
  return id;
}

// The resident memory of a process and everything under it, in MB.
export function treeRssMb(root: number, proc = '/proc'): number {
  const children = new Map<number, number[]>();
  const rss = new Map<number, number>();
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(join(proc, name, 'stat'), 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
      const parent = Number(fields[1]);
      const pages = Number(fields[21]);
      if (Number.isNaN(parent) || Number.isNaN(pages)) continue;
      children.set(parent, [...(children.get(parent) ?? []), Number(name)]);
      rss.set(Number(name), pages * 4096);
    } catch {
      continue; // gone meanwhile
    }
  }
  let total = 0;
  const todo = [root];
  for (let pid = todo.pop(); pid !== undefined; pid = todo.pop()) {
    total += rss.get(pid) ?? 0;
    todo.push(...(children.get(pid) ?? []));
  }
  return Math.floor(total / MB);
}

const SIGNALS = ['SIGTERM', 'SIGHUP'] as const;

// -> [exit code, or the signal that ended it; peak MB]
export async function runMeasured(
  o: Options,
  argv: readonly string[],
  id: string | undefined,
): Promise<[number | NodeJS.Signals, number]> {
  const child = Bun.spawn(['nice', '-n', '19', ...argv], { stdio: ['inherit', 'inherit', 'inherit'] });
  const forward = (signal: NodeJS.Signals): void => {
    child.kill(signal);
  };
  for (const s of SIGNALS) process.on(s, forward);
  let peak = 0;
  for (let ended = false; !ended;) {
    const rss = treeRssMb(child.pid, o.proc);
    peak = Math.max(peak, rss);
    if (id) writeJsonAtomic(join(o.spool, spoolFiles.run(id)), { rss_mb: rss });
    ended = await Promise.race([Bun.sleep(1000).then(() => false), child.exited.then(() => true)]);
  }
  const code = await child.exited;
  for (const s of SIGNALS) process.off(s, forward);
  return [child.signalCode ?? code, peak];
}

export function report(o: Options, id: string, tool: string, signature: string, peak: number): void {
  writeJsonAtomic(join(o.spool, spoolFiles.done(id)), { signature, peak_mb: DAEMON_TOOLS.has(tool) ? null : peak });
  for (const file of [spoolFiles.job(id), spoolFiles.go(id), spoolFiles.run(id)])
    rmSync(join(o.spool, file), { force: true });
}

// Why the broker refused the job (the disk budget is full), its files cleared; undefined when it was not refused.
export function refusedWhy(o: Options, id: string): string | undefined {
  const refused = readJson(join(o.spool, spoolFiles.refused(id)), SpoolRefused);
  if (refused === undefined) return undefined;
  for (const file of [spoolFiles.job(id), spoolFiles.refused(id)]) rmSync(join(o.spool, file), { force: true });
  return refused.reason;
}

export async function main(argv: readonly string[], o: Options = defaults()): Promise<number | NodeJS.Signals> {
  const [tool = '', real = '', ...args] = argv;
  // a no-op, not an ignore: the child still gets Ctrl-C from the terminal, and this waits for it
  const ignore = (): void => undefined;
  process.on('SIGINT', ignore);
  process.on('SIGQUIT', ignore);
  const [signature, label] = describe(tool, args, o.cwd);
  const maxWait = readJson(join(o.spool, spoolFiles.settings), SpoolSettings)?.max_wait_s ?? DEFAULT_MAX_WAIT_S;
  let id: string | undefined;
  try {
    id = await admit(o, tool, signature, label, o.now() + maxWait);
  } catch {
    id = undefined; // no spool to write: run anyway
  }
  const refused = id ? refusedWhy(o, id) : undefined;
  if (refused !== undefined) {
    process.stderr.write(`${refused}\n`);
    return 1;
  }
  const leader = join(o.spool, `pid-${process.pid}`); // the shim skips the gate below this process
  try {
    writeFileSync(leader, '');
  } catch {
    // no spool folder: nothing to mark
  }
  let result: [number | NodeJS.Signals, number];
  try {
    result = await runMeasured(o, [real, ...args], id);
  } finally {
    rmSync(leader, { force: true });
  }
  if (id) {
    try {
      report(o, id, tool, signature, result[1]);
    } catch {
      // the broker learns nothing this time
    }
  }
  return result[0];
}

// Ends this process as the command ended: its exit code, or the same signal.
export function exitAs(outcome: number | NodeJS.Signals): never {
  if (typeof outcome === 'number') process.exit(outcome);
  process.removeAllListeners(outcome);
  process.kill(process.pid, outcome);
  process.exit(128); // the signal was caught after all
}
