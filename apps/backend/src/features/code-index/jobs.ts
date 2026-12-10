// The code index's runs: the indexer spawned at the lowest priority and stopped at its limits, and the loop that queues
// the repositories due.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Queue } from 'bullmq';
import { Context, Effect, Layer } from 'effect';
import { errorText } from '@agentlab/platform/utils/text';
import type { Ctx } from '@/entry/accounts/ctx.ts';
import { removeTree } from '@/core/files.ts';
import { followInstalled, serverEnv } from './utils/codeindex.ts';
import {
  due,
  enqueue,
  EXIT_MISSING,
  lowest,
  LOOP_MS,
  MARK,
  memoryCeilingMb,
  RUN_LIMIT_MS,
  runMemoryMb,
  runPids,
  WATCH_MS,
  type Limits,
  type Runner,
} from './utils/job.ts';

export { CODE_INDEX, codeIndex, codeIndexNightly } from './utils/defs.ts';

interface Runs {
  // a runner of `command` (codebase-memory-mcp, or a stand-in in tests) that is stopped at its limits. Each run gets a
  // daemon of its own (CBM_RUNTIME_DIR): a chat's daemon would build it outside our priority and memory watch
  readonly spawnRunner: (command: readonly string[], limits: () => Limits, env?: Record<string, string>) => Runner;
  readonly realRunner: (ctx: Ctx) => Runner;
  // each minute: the repositories due get their job (a repository already waiting is not added twice), and the server
  // follows the program appearing or going (the host agent's installs after its Accounts app started)
  readonly indexLoop: (ctx: Ctx, queue: Queue) => Effect.Effect<() => void>;
}

export class CodeIndexJobs extends Context.Service<CodeIndexJobs, Runs>()('agentlab/code-index/CodeIndexJobs') {
  static make(): Runs {
    const spawnRunner: Runs['spawnRunner'] =
      (command, limits, env = {}) =>
      (argv, cancelled) =>
        Effect.runPromise(
          Effect.promise(async () => {
            const { limitMs, memoryMb, watchMs = WATCH_MS } = limits();
            const run = randomUUID();
            const runtime = mkdtempSync(join(tmpdir(), 'code-index-'));
            let proc;
            try {
              proc = Bun.spawn([...command, ...argv], {
                env: { ...process.env, ...env, CBM_RUNTIME_DIR: runtime, [MARK]: run },
                stdin: 'ignore',
                stdout: 'ignore',
                stderr: 'pipe',
                detached: true, // its own process group: a cancel, the time limit or our exit ends all of it
              });
            } catch (error) {
              removeTree(runtime);
              return { code: EXIT_MISSING, out: errorText(error) };
            }
            const stop = (): void => {
              for (const pid of [-proc.pid, ...runPids(run)]) {
                try {
                  process.kill(pid, 'SIGKILL');
                } catch {
                  // already gone
                }
              }
            };
            cancelled.addEventListener('abort', stop, { once: true });
            process.once('exit', stop);
            const late = { timedOut: false, oom: false };
            const timer = setTimeout(() => {
              late.timedOut = true;
              stop();
            }, limitMs);
            // the container's cgroup is read-only and its own budget setting is no ceiling, so the memory is watched
            // from here
            const watch = setInterval(() => {
              if (runMemoryMb(runPids(run)) <= memoryMb) return;
              late.oom = true;
              stop();
            }, watchMs);
            const stderr = await new Response(proc.stderr).text();
            const code = await proc.exited;
            clearTimeout(timer);
            clearInterval(watch);
            if (late.oom || late.timedOut || cancelled.aborted) stop(); // its daemon and worker too
            cancelled.removeEventListener('abort', stop);
            process.removeListener('exit', stop);
            removeTree(runtime);
            const tail = stderr.trim().split('\n').slice(-20).join('\n');
            const why = late.oom
              ? `killed over its ${memoryMb} MB memory ceiling`
              : late.timedOut
                ? `stopped after ${Math.round(limitMs / 1000)} s, still running`
                : '';
            return { code, out: `${why}\n${tail}`.trim(), oom: late.oom };
          }),
        );

    return {
      spawnRunner,
      realRunner: (ctx) =>
        spawnRunner(
          lowest(ctx.env.codebaseMemory),
          () => ({ limitMs: RUN_LIMIT_MS, memoryMb: memoryCeilingMb() }),
          serverEnv(ctx),
        ),
      indexLoop: (ctx, queue) =>
        Effect.sync(() => {
          const followInstall = followInstalled(ctx);
          const tick = async (): Promise<void> => {
            try {
              await followInstall();
              await enqueue(queue, await due(ctx));
            } catch (error) {
              ctx.log.warn('code index: finding the repositories to index failed:', error);
            }
          };
          void tick();
          const timer = setInterval(() => void tick(), LOOP_MS);
          return () => {
            clearInterval(timer);
          };
        }),
    };
  }

  static layer: Layer.Layer<CodeIndexJobs> = Layer.sync(CodeIndexJobs, () => CodeIndexJobs.make());
}
