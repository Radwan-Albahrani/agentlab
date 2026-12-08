// Orphaned and zombie processes inside an agent's container, read from the host's /proc. An orphan is a process
// re-parented to the container's init that is not one of supervisord's programs: its T3 or Claude session is gone. One
// that is a test run, a headless browser or node/bun, has lived ORPHAN_HOURS and works outside any live chat's folder
// is stopped with everything it started; every other orphan, and every zombie, is reported with why it stays. (The
// agent's own worker already stops orphans that sit idle; these are the ones still burning CPU.)
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { runtime } from '@agentlab/core/runtime';
import { askAccounts } from '../../../../utils/accounts-client.ts';
import type { Host } from '../../../../entry/host/context.ts';
import { hours } from './age.ts';

export const ORPHAN_HOURS = 2;
const TICKS = 100; // the kernel's USER_HZ: /proc/<pid>/stat counts start times in these
export const STOP_WAIT_MS = 5_000; // how long a SIGTERM'd process gets to leave /proc before it counts as not stopped
const SUPERVISOR = 'supervisorctl -c /etc/agent-supervisord.conf';

export interface Proc {
  pid: number; // the host's
  inner: number; // the container's own pid (1 is its init)
  parent: number; // the host's pid of its parent
  state: string; // R, S, D, Z, ...
  start: number; // ticks after boot
  uid: number;
  argv: string[];
  cwd: string; // as the container sees it
}

const text = (path: string): string => readFileSync(path, 'utf8');

function link(path: string): string {
  try {
    return readlinkSync(path);
  } catch {
    return '';
  }
}

function readProc(proc: string, pid: number): Proc | undefined {
  try {
    const stat = text(`${proc}/${pid}/stat`);
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
    const status = text(`${proc}/${pid}/status`);
    const nspid = /^NSpid:\s*(.*)$/m.exec(status)?.[1]?.trim().split(/\s+/).at(-1);
    const uid = /^Uid:\s*(\d+)/m.exec(status)?.[1];
    return {
      pid,
      inner: Number(nspid ?? pid),
      parent: Number(fields[1]),
      state: fields[0] ?? '',
      start: Number(fields[19]),
      uid: Number(uid ?? -1),
      argv: text(`${proc}/${pid}/cmdline`).split('\0').filter(Boolean),
      cwd: link(`${proc}/${pid}/cwd`),
    };
  } catch {
    return undefined; // gone meanwhile, or unreadable
  }
}

// Every process in the pid namespace of the container whose init is `init` (a host pid).
export function readProcs(init: number, proc = '/proc'): Proc[] {
  const ns = link(`${proc}/${init}/ns/pid`);
  if (!ns) return [];
  const out: Proc[] = [];
  const pids = readdirSync(proc).filter((name) => /^\d+$/.test(name));
  for (const name of pids.toSorted((a, b) => Number(a) - Number(b))) {
    if (link(`${proc}/${name}/ns/pid`) !== ns) continue;
    const p = readProc(proc, Number(name));
    if (p) out.push(p);
  }
  return out;
}

export function bootTime(proc = '/proc'): number {
  return Number(/^btime (\d+)$/m.exec(text(`${proc}/stat`))?.[1] ?? 0);
}

// What kind of throwaway process it is, or undefined when it is none the janitor stops.
export function kindOf(argv: readonly string[]): string | undefined {
  const prog = basename(argv[0] ?? '');
  const rest = argv.slice(1);
  if (/^(chrome|chromium|chromium-browser|google-chrome|headless_shell|chrome-headless-shell)$/.test(prog)) {
    return prog.includes('headless') || rest.some((a) => a.startsWith('--headless')) ? 'headless browser' : undefined;
  }
  if (prog === 'bun' && rest[0] === 'test') return 'bun test';
  if (['vitest', 'jest'].includes(prog) || rest.some((a) => /(^|\/)(vitest|jest)(\.m?js)?$/.test(a))) return 'test run';
  if (rest.some((a) => /(^|\/)playwright(\.m?js)?$/.test(a)) && rest.includes('test')) return 'test run';
  if (['node', 'bun', 'npm', 'npx', 'bunx', 'pnpm', 'yarn', 'tsx'].includes(prog)) return prog;
  return undefined;
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 'es'}`;

// The worktree (a key of `done`) the folder is in, if any.
function worktreeOf(cwd: string, done: Map<string, number | null>): string | undefined {
  for (const wt of done.keys()) if (cwd === wt || cwd.startsWith(`${wt}/`)) return wt;
  return undefined;
}

export interface Sweep {
  chats: () => Promise<Map<string, number | null> | undefined>; // the agent's chatsDone (janitor.ts)
  proc?: string;
  now?: number; // epoch s
  kill?: (pid: number) => void;
  waitMs?: number;
}

const term = (pid: number): void => {
  process.kill(pid, 'SIGTERM');
};

// The container's processes; [] when it has stopped or its init can't be found.
async function processesOf(host: Host, cid: string, proc: string): Promise<[number, Proc[]]> {
  const { code, out } = await host.run(['docker', 'inspect', '-f', '{{.State.Pid}}', cid]);
  const init = Number(out.trim());
  if (code !== 0 || !Number.isInteger(init) || init <= 0) return [0, []];
  return [init, readProcs(init, proc)];
}

// supervisord's own pid and its programs' (the container's pids); undefined when it can't say.
async function supervised(host: Host, cid: string): Promise<Set<number> | undefined> {
  const { code, out } = await host.run([
    'docker',
    'exec',
    '-u',
    'agent',
    cid,
    'sh',
    '-c',
    `${SUPERVISOR} pid && ${SUPERVISOR} pid all`,
  ]);
  const pids = out
    .split(/\s+/)
    .filter((x) => /^\d+$/.test(x))
    .map(Number);
  return code === 0 && pids.length ? new Set(pids) : undefined;
}

export async function sweepProcesses(
  host: Host,
  agent: string,
  cid: string,
  dry: boolean,
  opts: Sweep,
): Promise<CleanupItem[]> {
  const proc = opts.proc ?? '/proc';
  const now = opts.now ?? Date.now() / 1000;
  const kill = opts.kill ?? term;
  const [init, all] = await processesOf(host, cid, proc);
  if (!all.length) return [];
  const item = (name: string, outcome: CleanupItem['outcome'], why: string): CleanupItem => ({
    kind: 'process',
    agent,
    name,
    outcome,
    why,
    bytes: 0,
  });
  const zombies = all.filter((p) => p.state === 'Z');
  const children = all.filter((p) => p.parent === init && p.inner !== 1 && p.state !== 'Z');
  if (!children.length && !zombies.length) return [];
  const own = await supervised(host, cid);
  if (!own)
    return [item('processes', 'skipped', "supervisord didn't say which processes are its own, so none stopped")];
  const orphans = children.filter((p) => !own.has(p.inner));
  const items: CleanupItem[] = [];
  const stopped = new Set<number>();
  let done: Map<string, number | null> | undefined;
  let busy: boolean | undefined;
  if (orphans.length) done = await opts.chats();
  const boot = orphans.length ? bootTime(proc) : 0;
  for (const p of orphans) {
    const kind = kindOf(p.argv);
    const name = kind ?? basename(p.argv[0] ?? '?');
    const age = now - (boot + p.start / TICKS);
    if (p.uid === 0) {
      items.push(item(name, 'skipped', 'runs as root in the agent'));
      continue;
    }
    if (!kind) {
      items.push(item(name, 'skipped', 'not a test run, headless browser, node or bun'));
      continue;
    }
    if (age < ORPHAN_HOURS * 3600) {
      items.push(item(name, 'skipped', `orphaned, but started ${hours(age)} ago; stopped after ${ORPHAN_HOURS} h`));
      continue;
    }
    if (!done) {
      items.push(item(name, 'skipped', "the agent's T3 didn't answer, so a live chat can't be ruled out"));
      continue;
    }
    const wt = worktreeOf(p.cwd, done);
    const since = wt === undefined ? undefined : done.get(wt);
    if (wt !== undefined && since === null) {
      items.push(item(name, 'skipped', "its folder is a live chat's worktree"));
      continue;
    }
    if (since !== undefined && since !== null && now - since < ORPHAN_HOURS * 3600) {
      items.push(item(name, 'skipped', `its chat finished ${hours(now - since)} ago`));
      continue;
    }
    if (wt === undefined) {
      busy ??= await askAccounts(host, agent, cid, runtime.busy, {}).then(
        (r) => r.busy,
        () => true, // an agent that can't say counts as busy
      );
      if (busy) {
        items.push(item(name, 'skipped', "a chat is running and this isn't in a finished chat's worktree"));
        continue;
      }
    }
    const tree = [p, ...descendants(all, p.pid)];
    const failed = dry ? [] : stop(tree, proc, kill);
    const alive = dry || failed.length ? [] : await stillRunning(tree, proc, opts.waitMs ?? STOP_WAIT_MS);
    for (const t of tree) if (!failed.includes(t.pid) && !alive.includes(t.pid)) stopped.add(t.pid);
    const started = tree.length > 1 ? `, with ${plural(tree.length - 1, 'process')} it started` : '';
    if (failed.length) items.push(item(name, 'failed', `orphaned ${hours(age)}; it would not stop`));
    else if (alive.length) {
      const wait = (opts.waitMs ?? STOP_WAIT_MS) / 1000;
      items.push(item(name, 'failed', `orphaned ${hours(age)}; sent SIGTERM, still running after ${wait} s`));
    } else items.push(item(name, 'cleaned', `orphaned, its session gone; running ${hours(age)}${started}`));
  }
  items.push(...zombieItems(agent, zombies, init, stopped));
  return items;
}

function descendants(all: readonly Proc[], pid: number): Proc[] {
  const out: Proc[] = [];
  for (const c of all.filter((p) => p.parent === pid)) out.push(c, ...descendants(all, c.pid));
  return out;
}

// SIGTERM to each process that is still the one seen (a pid reused meanwhile is left alone); the pids that refused.
function stop(tree: readonly Proc[], proc: string, kill: (pid: number) => void): number[] {
  const failed: number[] = [];
  for (const p of tree) {
    if (readProc(proc, p.pid)?.start !== p.start) continue;
    try {
      kill(p.pid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failed.push(p.pid);
    }
  }
  return failed;
}

// The pids /proc still shows as the same live process once `waitMs` passed (a zombie has stopped).
async function stillRunning(tree: readonly Proc[], proc: string, waitMs: number): Promise<number[]> {
  const live = (): number[] =>
    tree
      .filter((p) => {
        const now = readProc(proc, p.pid);
        return now?.start === p.start && now.state !== 'Z';
      })
      .map((p) => p.pid);
  for (const until = performance.now() + waitMs; ;) {
    const left = live();
    if (!left.length || performance.now() >= until) return left;
    await Bun.sleep(Math.min(200, waitMs));
  }
}

// Zombies only need their parent to collect them: the ones whose orphaned parent was stopped go with it.
function zombieItems(agent: string, zombies: readonly Proc[], init: number, stopped: Set<number>): CleanupItem[] {
  const groups: [CleanupItem['outcome'], string, number][] = [
    ['cleaned', 'their orphaned parent was stopped', zombies.filter((z) => stopped.has(z.parent)).length],
    ['skipped', "the container's init collects them", zombies.filter((z) => z.parent === init).length],
    [
      'skipped',
      "their parent is still running and hasn't collected them",
      zombies.filter((z) => z.parent !== init && !stopped.has(z.parent)).length,
    ],
  ];
  return groups
    .filter(([, , n]) => n > 0)
    .map(([outcome, why, n]) => ({
      kind: 'zombie',
      agent,
      name: `${n} zombie process${n === 1 ? '' : 'es'}`,
      outcome,
      why,
      bytes: 0,
    }));
}
