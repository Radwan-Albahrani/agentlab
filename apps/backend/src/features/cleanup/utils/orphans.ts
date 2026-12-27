// Stops orphans (processes re-parented to init, not supervisord's) when neither they nor anything below them used CPU
// for JANITOR_IDLE_MINUTES. Each look is the agent-worker's `janitor` job; what it saw stays in the worker between
// looks (orphans.service.ts reads /proc; this is what a look decides).
import { logger } from '@agentlab/platform/log';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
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

export type Orphan = Proc & Tree;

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
    for (const [pid, { members, cpu, cmd }] of current) {
      if (keep.has(pid)) continue;
      const prev = this.seen.get(pid);
      // A child that came or went (taking its ticks with it) counts as activity, as does a pid reused.
      if (!prev || prev.members !== members || prev.cpu !== cpu) {
        this.seen.set(pid, { members, cpu, idleSince: now });
      } else if (now - prev.idleSince >= this.idleMs) {
        log.info(
          `stopping idle orphan ${pid} (no CPU for ${Math.floor(this.idleMs / MINUTE_MS)} min): ${cmd.slice(0, 150)}`,
        );
        try {
          this.kill(pid);
        } catch {
          // already gone
        }
        this.seen.delete(pid);
        stopped.push(pid);
      }
    }
    for (const pid of this.seen.keys()) if (!current.has(pid)) this.seen.delete(pid);
    return stopped;
  }
}

// How long an orphan's tree may use no CPU: JANITOR_IDLE_MINUTES (10 by default).
export function idleMs(env: Record<string, string | undefined> = process.env): number {
  return Number(env['JANITOR_IDLE_MINUTES'] || 10) * MINUTE_MS;
}
