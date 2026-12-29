// Stops orphans (processes re-parented to init, not supervisord's) that are idle for JANITOR_IDLE_MINUTES, they and
// everything below them: a server, script or headless browser using next to no CPU, anything else none at all. One that
// listens on a port gets three times as long and never goes while someone connects to it; one whose folder was deleted
// goes at once. Each look is the agent-worker's `janitor` job; what it saw stays in the worker between looks
// (orphans.service.ts reads /proc; this is what a look decides).
import { logger } from '@agentlab/platform/log';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { parseStat, type ProcStat } from '@/core/utils/proc-stat.ts';

const log = logger('janitor');

export interface Proc {
  parent: number;
  start: number;
  cpu: number; // user + system ticks
  cmd: string;
}

// A process from the text of its /proc/<pid>/stat and cmdline; undefined for a kernel thread (no command line).
export function procOf(pid: string, stat: string, cmdline: string): Proc | undefined {
  const cmd = cmdline.replaceAll('\0', ' ').trim();
  if (!cmd) return undefined;
  const { parent, start, cpu } = parseStat(stat, `/proc/${pid}/stat`);
  return { parent, start, cpu, cmd };
}

export interface Tree {
  cpu: number; // the ticks of every process in it
  members: string; // which processes are in it, by pid and start time
}

export type Orphan = Proc &
  Tree & {
    listening?: boolean; // something in the tree listens on a TCP port
    connected?: boolean; // and someone is connected to it, or was a moment ago
    gone?: boolean; // the folder it works in was deleted
    chat?: boolean; // started by a chat T3 still knows it by (T3CODE_THREAD_ID)
    throwaway?: boolean; // a server, script or headless browser (procs.ts's kinds), which tick while idle
  };

export const IDLE_CORE_SHARE = 0.02; // a throwaway tree using less of a core than this does nothing
export const SERVER_WINDOWS = 3; // a listening tree gets this many idle windows: QA comes back to a server

const TICKS_PER_SECOND = 100; // the kernel's USER_HZ

// The sockets of /proc/net/tcp{,6}: the port each listening one has (by inode), and every port with a connection, open
// or just closed, at either end.
export function tcpOf(table: string): { listening: Map<string, number>; used: Set<number> } {
  const listening = new Map<string, number>();
  const used = new Set<number>();
  const port = (address: string): number => Number.parseInt(address.slice(address.lastIndexOf(':') + 1), 16);
  for (const row of table.split('\n')) {
    const [slot, local = '', remote = '', state, , , , , , inode = ''] = row.trim().split(/\s+/);
    if (!slot?.endsWith(':') || slot === 'sl:') continue;
    if (state === '0A') listening.set(inode, port(local));
    else {
      used.add(port(local));
      used.add(port(remote));
    }
  }
  used.delete(0);
  return { listening, used };
}

// The process `root` with everything below it.
export function treeOf(root: number, stats: Map<number, ProcStat>): Tree {
  const children = new Map<number, number[]>();
  for (const [pid, { parent }] of stats) children.set(parent, [...(children.get(parent) ?? []), pid]);
  const members: string[] = [];
  let cpu = 0;
  const pids = [root];
  for (const pid of pids) {
    const stat = stats.get(pid);
    if (!stat) continue;
    cpu += stat.cpu;
    members.push(`${pid}:${stat.start}`);
    pids.push(...(children.get(pid) ?? []));
  }
  return { cpu, members: members.toSorted().join(' ') };
}

// The pids `supervisorctl pid all` printed, and the worker's own.
export function supervisedOf(out: string): Set<number> {
  const pids = out
    .split(/\s+/)
    .filter((x) => /^\d+$/.test(x))
    .map(Number);
  return new Set([...pids, process.pid]);
}

interface Seen extends Tree {
  idleSince: number;
  at: number; // the last look
}

export class Janitor {
  private readonly seen = new Map<number, Seen>();
  private readonly idleMs: number;
  private readonly kill: (pid: number) => void;

  constructor(idleMs: number, kill: (pid: number) => void = (pid) => process.kill(pid, 'SIGTERM')) {
    this.idleMs = idleMs;
    this.kill = kill;
  }

  // One look -> the pids it stopped.
  look(current: Map<number, Orphan>, keep: Set<number>, now = Date.now()): number[] {
    const stopped: number[] = [];
    const stop = (pid: number, why: string, cmd: string): void => {
      log.info(`stopping orphan ${pid} (${why}): ${cmd.slice(0, 150)}`);
      try {
        this.kill(pid);
      } catch {
        // already gone
      }
      this.seen.delete(pid);
      stopped.push(pid);
    };
    for (const [pid, orphan] of current) {
      if (keep.has(pid)) continue;
      const { members, cpu, cmd, listening, connected, gone, chat, throwaway } = orphan;
      if (gone && !connected) {
        stop(pid, 'the folder it works in was deleted', cmd);
        continue;
      }
      const prev = this.seen.get(pid);
      // a chat's server is T3's to stop, when the chat ends
      const inUse = connected === true || (chat === true && listening === true);
      // what may be a person's or a chat's own job has to use nothing at all, a throwaway one next to nothing
      const share = throwaway && !chat ? IDLE_CORE_SHARE : 0;
      const allowed = prev ? (share * (now - prev.at) * TICKS_PER_SECOND) / SECOND_MS : 0;
      // A child that came or went (taking its ticks with it) counts as activity, as does a pid reused.
      if (!prev || inUse || prev.members !== members || cpu - prev.cpu > allowed) {
        this.seen.set(pid, { members, cpu, idleSince: now, at: now });
        continue;
      }
      this.seen.set(pid, { ...prev, cpu, at: now });
      const window = this.idleMs * (listening ? SERVER_WINDOWS : 1);
      if (now - prev.idleSince >= window) {
        const unused = listening ? ', nobody connected' : '';
        stop(pid, `idle for ${Math.floor(window / MINUTE_MS)} min${unused}`, cmd);
      }
    }
    for (const pid of this.seen.keys()) if (!current.has(pid)) this.seen.delete(pid);
    return stopped;
  }
}

// How long an orphan's tree may sit idle: JANITOR_IDLE_MINUTES (10 by default).
export function idleMs(env: Record<string, string | undefined> = process.env): number {
  return Number(env['JANITOR_IDLE_MINUTES'] || 10) * MINUTE_MS;
}
