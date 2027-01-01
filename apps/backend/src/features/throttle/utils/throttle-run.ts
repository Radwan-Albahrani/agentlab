// agent-throttle-run <tool> <real tool> <args...>: runs one heavy command (a build, a test run, an install) the throttle
// shim sent here, once the host's broker says go, and reports its peak memory and cores so the broker learns them; when
// the broker refuses it (the disk budget is full) it fails with the broker's reason. Without a live broker it waits until
// this agent's own memory has room. Runs the command on the job cores at nice 19, so T3 (nice 0) comes first; a
// review's keeps the niceness of its tool shell (AGENT_REVIEW, load-env.sh). (The run itself is run.service.ts; this is
// what it is made of.)
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SPOOL_DIR } from '@agentlab/platform/requests/spool';
import { Effect } from 'effect';
import type { Project } from '../proc.service.ts';

export const FALLBACK_ESTIMATE_MB = 1500;
export const LOCAL_HEADROOM_MB = 1024;
export const DAEMON_TOOLS = new Set(['docker']); // their work runs in a daemon outside the measured tree: don't learn from them
export const MB = 2 ** 20;
export const SIGNALS = ['SIGTERM', 'SIGHUP'] as const;

export interface Options {
  spool: string;
  cwd: string;
  cgroup: string; // this agent's cgroup folder
  proc: string;
  now: () => number; // epoch ms
  sleep: (ms: number) => Effect.Effect<void>;
  review?: boolean; // the command is a review's
  jobCores?: string | undefined; // the image's agent-job-cores, which runs the command off T3's core
}

export function defaults(): Options {
  return {
    spool: join(homedir(), SPOOL_DIR),
    cwd: process.cwd(),
    cgroup: '/sys/fs/cgroup',
    proc: '/proc',
    now: () => Date.now(),
    sleep: (ms) => Effect.sleep(ms),
    review: process.env['AGENT_REVIEW'] === '1',
    jobCores: Bun.which('agent-job-cores') ?? undefined,
  };
}

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const RUNS_NEXT = new Set(['run', 'exec', 'turbo', 'nx']); // the word after one of these says what runs

// [what the broker learns under, the label the owner sees]. The command is its first two words, more while the last
// says nothing by itself, and every task of a turbo run; a path into the checkout counts from its root. Runs of single
// test files are learned as one command: they are alike, and each file is mostly run once.
export function describe(tool: string, args: readonly string[], project: Project): [string, string] {
  const words = args
    .filter((a) => !a.startsWith('-') && !/^\d+$/.test(a)) // a port or a count is not what runs
    .map((a) => (a.startsWith(`${project.root}/`) ? a.slice(project.root.length + 1) : a));
  let take = 2;
  while (take < words.length && RUNS_NEXT.has(words[take - 1] ?? '')) take++;
  if (words.slice(0, take).includes('turbo') || tool === 'turbo') take = words.length;
  const command = [tool, ...words.slice(0, take)];
  const several = words.filter((w) => TEST_FILE.test(w)).length > 1;
  const learned = command.map((w) => (TEST_FILE.test(w) ? (several ? '<test files>' : '<test file>') : w));
  return [`${learned.join(' ')} @ ${project.learns}`, `${command.join(' ')} · ${project.label}`];
}

const RUNS_A_FILE = /(^|\/)(tsx|ts-node|vite-node|node|bun|deno|python3?)$/; // the file after one of these is the program

// The signature with the files a command works on left out: a lint of a new file is judged by lints of other files.
// undefined when it names none.
export function alikeOf(signature: string): string | undefined {
  const at = signature.lastIndexOf(' @ ');
  if (at === -1) return undefined;
  const words = signature.slice(0, at).split(' ');
  const alike = words.map((w, i) => {
    const before = words[i - 1] ?? '';
    if (i < 2 || RUNS_NEXT.has(before) || RUNS_A_FILE.test(before)) return w;
    return /\.[a-z]\w*$/i.test(w) ? '<file>' : w;
  });
  return alike.includes('<file>') ? `${alike.join(' ')}${signature.slice(at)}` : undefined;
}

// Memory left under this agent's own limit from its cgroup's memory.max, memory.current and memory.stat (file cache
// counts as free); as good as unlimited when unknown.
export function roomOf(max: string, current: string, stat: string): number {
  const limit = max.trim();
  const used = Number(current);
  const rows = new Map(
    stat
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ') as [string, string]),
  );
  if (!/^\d+$/.test(limit) || Number.isNaN(used)) return 1e6;
  return Math.floor((Number(limit) - used + Number(rows.get('file') ?? 0)) / MB);
}

// Ends this process as the command ended: its exit code, or the same signal.
export function exitAs(outcome: number | NodeJS.Signals): never {
  if (typeof outcome === 'number') process.exit(outcome);
  process.removeAllListeners(outcome);
  process.kill(process.pid, outcome);
  process.exit(128); // the signal was caught after all
}
