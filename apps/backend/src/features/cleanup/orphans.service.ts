// The agent's side of the cleanup: stops orphans (processes re-parented to init, not supervisord's) that used no CPU
// for JANITOR_IDLE_MINUTES. A look is the agent-worker's `janitor` job; what it saw stays in the service between looks.
import { readdirSync, readFileSync } from 'node:fs';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { exec, SUPERVISOR, type Exec } from '@/features/toolbox/index.ts';
import { idleSeconds, Janitor, procOf, supervisedOf, type Proc } from './utils/orphans.ts';

export interface CleanupOrphans {
  readonly look: Effect.Effect<number[], CheckFailed>; // the pids it stopped
  // a process's parent, start time, CPU ticks and command line; undefined for a kernel thread (no command line)
  readonly readProc: (pid: string, proc?: string) => Proc | undefined;
  // processes whose parent is init, other than init itself
  readonly orphans: (proc?: string) => Map<number, Proc>;
  readonly supervised: (run?: Exec) => Effect.Effect<Set<number>, CheckFailed>;
}

export class CleanupOrphansService extends Context.Service<CleanupOrphansService, CleanupOrphans>()(
  'agentlab/cleanup/CleanupOrphansService',
) {
  static make(idleS: number = idleSeconds(), kill?: (pid: number) => void): CleanupOrphans {
    const janitor = new Janitor(idleS, kill);

    const readProc = (pid: string, proc = '/proc'): Proc | undefined =>
      procOf(pid, readFileSync(`${proc}/${pid}/stat`, 'utf8'), readFileSync(`${proc}/${pid}/cmdline`).toString('utf8'));

    const orphans = (proc = '/proc'): Map<number, Proc> => {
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
    };

    const supervised = (run: Exec = exec): Effect.Effect<Set<number>, CheckFailed> =>
      Effect.tryPromise({
        try: async () => supervisedOf((await run([...SUPERVISOR, 'pid', 'all'])).stdout),
        catch: failing('orphans'),
      });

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

  static readonly layer: Layer.Layer<CleanupOrphansService> = Layer.sync(CleanupOrphansService, () =>
    CleanupOrphansService.of(CleanupOrphansService.make()),
  );
}
