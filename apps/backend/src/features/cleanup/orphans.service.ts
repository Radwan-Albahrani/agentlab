// The agent's side of the cleanup: stops orphans (processes re-parented to init, not supervisord's) that are idle
// (utils/orphans.ts says what that is). A look is the agent-worker's `janitor` job; what it saw stays in the service
// between looks.
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { parseStat, type ProcStat } from '@/core/utils/proc-stat.ts';
import { SUPERVISOR, ToolboxExecService, type Exec } from '@/features/toolbox/index.ts';
import { idleMs, Janitor, procOf, supervisedOf, tcpOf, treeOf, type Orphan, type Proc } from './utils/orphans.ts';
import { kindOf } from './utils/procs.ts';

export interface CleanupOrphans {
  readonly look: Effect.Effect<number[], CheckFailed>; // the pids it stopped
  // a process's parent, start time, CPU ticks and command line; undefined for a kernel thread (no command line)
  readonly readProc: (pid: string, proc?: string) => Proc | undefined;
  // processes whose parent is init, other than init itself, each with the CPU ticks and members of its whole tree
  readonly orphans: (proc?: string) => Map<number, Orphan>;
  readonly supervised: () => Effect.Effect<Set<number>, CheckFailed>;
}

export class CleanupOrphansService extends Context.Service<CleanupOrphansService, CleanupOrphans>()(
  'agentlab/cleanup/CleanupOrphansService',
) {
  static make(run: Exec, idle: number = idleMs(), kill?: (pid: number) => void): CleanupOrphans {
    const janitor = new Janitor(idle, kill);

    const readProc = (pid: string, proc = '/proc'): Proc | undefined =>
      procOf(pid, readFileSync(`${proc}/${pid}/stat`, 'utf8'), readFileSync(`${proc}/${pid}/cmdline`).toString('utf8'));

    const orphans = (proc = '/proc'): Map<number, Orphan> => {
      const stats = new Map<number, ProcStat>();
      for (const name of readdirSync(proc)) {
        if (!/^\d+$/.test(name)) continue;
        try {
          stats.set(Number(name), parseStat(readFileSync(`${proc}/${name}/stat`, 'utf8')));
        } catch {
          continue; // gone, or unreadable
        }
      }
      const tcp = tcpOf(['tcp', 'tcp6'].map((name) => textOf(`${proc}/net/${name}`)).join('\n'));
      const out = new Map<number, Orphan>();
      for (const [pid, { parent }] of stats) {
        if (parent !== 1) continue;
        try {
          const info = readProc(String(pid), proc);
          if (!info) continue;
          const tree = treeOf(pid, stats);
          const ports = portsOf(tree.members, tcp.listening, proc);
          const argv = textOf(`${proc}/${pid}/cmdline`).split('\0').filter(Boolean);
          const environment = textOf(`${proc}/${pid}/environ`);
          out.set(pid, {
            ...info,
            ...tree,
            listening: ports.length > 0,
            connected: ports.some((port) => tcp.used.has(port)),
            gone: linkOf(`${proc}/${pid}/cwd`).endsWith(' (deleted)'),
            // one that can't be read counts as a chat's: the stricter rule
            chat: !environment || environment.split('\0').some((v) => v.startsWith('T3CODE_THREAD_ID=')),
            throwaway: kindOf(argv) !== undefined,
          });
        } catch {
          continue; // gone meanwhile
        }
      }
      return out;
    };

    const textOf = (path: string): string => {
      try {
        return readFileSync(path).toString('utf8');
      } catch {
        return '';
      }
    };

    const linkOf = (path: string): string => {
      try {
        return readlinkSync(path);
      } catch {
        return '';
      }
    };

    // The TCP ports the processes of a tree listen on.
    const portsOf = (members: string, listening: Map<string, number>, proc: string): number[] => {
      const ports: number[] = [];
      for (const member of members.split(' ')) {
        const folder = `${proc}/${member.split(':')[0] ?? ''}/fd`;
        let names: string[];
        try {
          names = readdirSync(folder);
        } catch {
          continue; // gone, or another user's
        }
        for (const name of names) {
          const inode = /^socket:\[(\d+)\]$/.exec(linkOf(`${folder}/${name}`))?.[1];
          const port = inode === undefined ? undefined : listening.get(inode);
          if (port !== undefined) ports.push(port);
        }
      }
      return ports;
    };

    const supervised = (): Effect.Effect<Set<number>, CheckFailed> =>
      run([...SUPERVISOR, 'pid', 'all']).pipe(
        Effect.map((ran) => supervisedOf(ran.stdout)),
        Effect.mapError(failing('orphans')),
      );

    return {
      look: Effect.gen(function* looking() {
        const current = yield* Effect.try({ try: () => orphans(), catch: failing('orphans') });
        return janitor.look(current, yield* supervised());
      }),
      readProc,
      orphans,
      supervised,
    };
  }

  static readonly layer: Layer.Layer<CleanupOrphansService, never, ToolboxExecService> = Layer.effect(
    CleanupOrphansService,
    Effect.gen(function* make() {
      const exec = yield* ToolboxExecService;
      return CleanupOrphansService.of(CleanupOrphansService.make(exec.run));
    }),
  );
}
