// Stops orphans (processes re-parented to init, not supervisord's) that used no CPU for JANITOR_IDLE_MINUTES. Each
// look is the agent-worker's `janitor` job; what it saw stays in the worker between looks.
import { readdirSync, readFileSync } from 'node:fs';
import { logger } from '@agentlab/platform/log';
import { exec, SUPERVISOR, type Exec } from '@/features/toolbox/index.ts';

const log = logger('janitor');

export interface Proc {
  parent: number;
  start: number;
  cpu: number; // user + system ticks
  cmd: string;
}

// A process's parent, start time, CPU ticks and command line; undefined for a kernel thread (no command line).
export function readProc(pid: string, proc = '/proc'): Proc | undefined {
  const stat = readFileSync(`${proc}/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
  const cmd = readFileSync(`${proc}/${pid}/cmdline`).toString('utf8').replaceAll('\0', ' ').trim();
  if (!cmd) return undefined;
  const num = (i: number): number => {
    const n = Number(fields[i]);
    if (!Number.isInteger(n)) throw new Error(`/proc/${pid}/stat: no field ${i}`);
    return n;
  };
  return { parent: num(1), start: num(19), cpu: num(11) + num(12), cmd };
}

// Processes whose parent is init, other than init itself.
export function orphans(proc = '/proc'): Map<number, Proc> {
  const out = new Map<number, Proc>();
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name) || name === '1') continue;
    let info: Proc | undefined;
    try {
      info = readProc(name, proc);
    } catch {
      continue; // gone, or unreadable
    }
    if (info?.parent === 1) out.set(Number(name), info);
  }
  return out;
}

export async function supervised(run: Exec = exec): Promise<Set<number>> {
  const out = (await run([...SUPERVISOR, 'pid', 'all'])).stdout;
  const pids = out
    .split(/\s+/)
    .filter((x) => /^\d+$/.test(x))
    .map(Number);
  return new Set([...pids, process.pid]);
}

interface Seen {
  start: number;
  cpu: number;
  idleSince: number;
}

export class Janitor {
  private readonly seen = new Map<number, Seen>();
  private readonly idleS: number;
  private readonly kill: (pid: number) => void;

  constructor(idleS: number, kill: (pid: number) => void = (pid) => process.kill(pid, 'SIGTERM')) {
    this.idleS = idleS;
    this.kill = kill;
  }

  // One look -> the pids it stopped.
  look(current: Map<number, Proc>, keep: Set<number>, now = Date.now() / 1000): number[] {
    const stopped: number[] = [];
    for (const [pid, { start, cpu, cmd }] of current) {
      if (keep.has(pid)) continue;
      const prev = this.seen.get(pid);
      if (!prev || prev.start !== start || prev.cpu !== cpu) {
        this.seen.set(pid, { start, cpu, idleSince: now });
      } else if (now - prev.idleSince >= this.idleS) {
        log.info(`stopping idle orphan ${pid} (no CPU for ${Math.floor(this.idleS / 60)} min): ${cmd.slice(0, 150)}`);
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

export function idleSeconds(env: Record<string, string | undefined> = process.env): number {
  return Number(env['JANITOR_IDLE_MINUTES'] || 10) * 60;
}
