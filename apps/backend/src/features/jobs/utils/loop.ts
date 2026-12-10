// The watcher's sensing loops: every 30 s storage, secrets and containers (each fix it finds becomes a job); every 15 s
// the alerts; every second the agents' request folders. They produce jobs and notices; they aren't jobs themselves.
// Each check is a feature's service; a failing one is said on the activity log and never stops the others.
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Request } from '@agentlab/platform/requests';
import type { Queue } from 'bullmq';
import { Effect, type ManagedRuntime } from 'effect';
import { AlertsApplier } from '@/features/alerts/index.ts';
import { CompanionsRequestsService } from '@/features/companions/index.ts';
import { SecretsApplierService, type SecretsState } from '@/features/secrets/index.ts';
import { StacksApplier } from '@/features/stacks/index.ts';
import { StorageApplier, type StorageState } from '@/features/storage/index.ts';
import type { WatchServices } from '@/entry/host/layers.ts';
import type { Host } from '@/entry/host/context.ts';
import { type CheckFailed, failing } from '@/core/errors.ts';
import { ALERTS_EVERY_MS, CHECK_EVERY_MS, REQUEST_POLL_MS } from '@/entry/host/settings.ts';

type State = StorageState & SecretsState;
type Services = ManagedRuntime.ManagedRuntime<WatchServices, never>;

const LOG_KEPT_S = 7 * 86400; // a finished job's log, once its job is gone from the queue

// One failing check never stops the others; its failure is on the hub's feed.
export const guarded = <R>(
  host: Host,
  name: string,
  step: Effect.Effect<void, CheckFailed, R>,
): Effect.Effect<void, never, R> =>
  step.pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        host.events.record('watcher', `${name} check failed`, error.why, false);
      }),
    ),
  );

// A step that is a plain promise, guarded the same way.
const guardedPromise = (host: Host, name: string, step: () => Promise<void>): Effect.Effect<void> =>
  guarded(host, name, Effect.tryPromise({ try: step, catch: failing(name) }));

// Job logs whose job the queue no longer has, a week after they were last written.
export async function pruneLogs(host: Host, queues: readonly Queue[]): Promise<void> {
  const dir = join(host.paths.watch, 'jobs');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.log')) continue;
    const id = name.slice(0, -4);
    const path = join(dir, name);
    if (Date.now() / 1000 - statSync(path).mtimeMs / 1000 < LOG_KEPT_S) continue;
    const kept = await Promise.all(queues.map((q) => q.getJob(id)));
    if (!kept.some(Boolean)) rmSync(path, { force: true });
  }
}

export async function checkOnce(host: Host, queues: readonly Queue[], services: Services): Promise<void> {
  const loaded = host.store.load('state.json');
  const state = (typeof loaded === 'object' && loaded !== null ? loaded : {}) as State;
  await services.runPromise(
    Effect.gen(function* checks() {
      yield* guarded(
        host,
        'storage',
        Effect.flatMap(Effect.service(StorageApplier), (s) => s.check(state)),
      );
      yield* guarded(
        host,
        'secrets',
        Effect.flatMap(Effect.service(SecretsApplierService), (s) => s.check(state)),
      );
      yield* guarded(
        host,
        'containers',
        Effect.flatMap(Effect.service(StacksApplier), (s) => s.check),
      );
    }),
  );
  host.store.dump('state.json', state);
  host.events.trim();
  await services.runPromise(guardedPromise(host, 'job logs', () => pruneLogs(host, queues)));
}

export function every(ms: number, step: () => Promise<void>, stop: AbortSignal): Promise<void> {
  return (async () => {
    while (!stop.aborted) {
      await step();
      await Bun.sleep(ms);
    }
  })();
}

// Runs until `stop`: checks in the background (docker is slow), requests every second.
export async function watch(
  host: Host,
  queues: readonly Queue[],
  services: Services,
  queueRequest: (agent: string, request: Request, legacy?: string) => Promise<unknown>,
  onCheck: () => Promise<void>,
  stop: AbortSignal,
): Promise<void> {
  await Promise.all([
    every(
      CHECK_EVERY_MS,
      async () => {
        await checkOnce(host, queues, services);
        await services.runPromise(guardedPromise(host, 'schedules', onCheck));
      },
      stop,
    ),
    every(
      REQUEST_POLL_MS,
      () =>
        services.runPromise(
          guarded(
            host,
            'agent requests',
            Effect.flatMap(Effect.service(CompanionsRequestsService), (c) => c.intake(queueRequest)),
          ),
        ),
      stop,
    ),
    // its own pace: under memory pressure the container checks above slow down, and this must not
    every(
      ALERTS_EVERY_MS,
      () =>
        services.runPromise(
          guarded(
            host,
            'alerts',
            Effect.flatMap(Effect.service(AlertsApplier), (a) => a.check),
          ),
        ),
      stop,
    ),
  ]);
}
