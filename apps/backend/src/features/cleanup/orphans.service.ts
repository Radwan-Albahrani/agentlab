// The agent's side of the cleanup: stops orphans (processes re-parented to init, not supervisord's) when neither they
// nor anything below them used CPU for JANITOR_IDLE_MINUTES. A look is the agent-worker's `janitor` job; what it saw
// stays in the service between looks.
import { readdirSync, readFileSync } from 'node:fs';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { parseStat, type ProcStat } from '@/core/utils/proc-stat.ts';
import { SUPERVISOR, ToolboxExecService, type Exec } from '@/features/toolbox/index.ts';
import { idleMs, Janitor, procOf, supervisedOf, treeOf, type Orphan, type Proc } from './utils/orphans.ts';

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
      const out = new Map<number, Orphan>();
      for (const [pid, { parent }] of stats) {
        if (parent !== 1) continue;
        try {
          const info = readProc(String(pid), proc);
          if (info) out.set(pid, { ...info, ...treeOf(pid, stats) });
        } catch {
          continue; // gone meanwhile
        }
      }
      return out;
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
