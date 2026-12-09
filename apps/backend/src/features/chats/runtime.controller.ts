// The routes into the agent's T3: contracts' `runtime` behind the owner's key (the hub, the gate, the host, agentctl,
// the updater), and the reads of contracts' `bridge` behind a companion's key. The scope they are served in checks
// the key; each route decodes, asks the Runtime service and maps a T3 failure to its status.
import { bridge } from '@agentlab/core/bridge';
import { runtime } from '@agentlab/core/runtime';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Runtime } from './runtime.service.ts';
import { answerOf } from './utils/answer.ts';

// The app's one runtime for this feature (made at main), running an Effect that needs the Runtime service.
export type Run = <A, E>(work: Effect.Effect<A, E, Runtime>) => Promise<A>;

export const RuntimeController = {
  // contracts' `runtime`: `app` is a scope that admits the owner's key alone
  owner(app: FastifyInstance, run: Run): void {
    serve(app, runtime.activity, () => run(Runtime.use((r) => r.activity.pipe(mapped))));
    serve(app, runtime.watch, (input) => run(Runtime.use((r) => r.watch(input).pipe(mapped))));
    serve(app, runtime.busy, async () => ({ busy: await run(Runtime.use((r) => r.busy.pipe(mapped))) }));
    serve(app, runtime.inflight, async () => ({ runs: await run(Runtime.use((r) => r.inflight.pipe(mapped))) }));
    serve(app, runtime.worktrees, () => run(Runtime.use((r) => r.worktrees.pipe(mapped))));
    serve(app, runtime.notice, async (input) => ({
      chat: await run(Runtime.use((r) => r.notice(input.text).pipe(mapped))),
    }));
    serve(app, runtime.projects, async () => ({ projects: await run(Runtime.use((r) => r.projects.pipe(mapped))) }));
    serve(app, runtime.addProject, async (input) => {
      await run(Runtime.use((r) => r.addProject(input.title, input.path).pipe(mapped)));
      return { ok: true as const };
    });
    serve(app, runtime.startChat, async (input) => ({
      thread: await run(Runtime.use((r) => r.startChat(input).pipe(mapped))),
    }));
    serve(app, runtime.restart, async () => {
      await run(Runtime.use((r) => r.restart.pipe(mapped)));
      return { ok: true as const };
    });
    serve(app, runtime.health, async () => ({ up: await run(Runtime.use((r) => r.health)) }));
  },

  // contracts' `bridge` reads: `app` is a scope that admits a companion's key alone
  companion(app: FastifyInstance, run: Run): void {
    serve(app, bridge.read, (input) => run(Runtime.use((r) => r.chats(input.chats).pipe(mapped))));
    serve(app, bridge.wait, async (input) => ({
      changed: await run(Runtime.use((r) => r.changed(input.chats, input.waitS).pipe(mapped))),
    }));
    serve(app, bridge.record, (input) => run(Runtime.use((r) => r.record(input.thread).pipe(mapped))));
    serve(app, bridge.settled, async (input) => ({
      settled: await run(Runtime.use((r) => r.settled(input.thread, input.waitS))),
    }));
    serve(app, bridge.routing, () => run(Runtime.use((r) => r.routing.pipe(mapped))));
    serve(app, bridge.model, async () => ({ model: await run(Runtime.use((r) => r.model)) }));
  },
};

const mapped = <A, E extends Parameters<typeof answerOf>[0], R>(work: Effect.Effect<A, E, R>) =>
  Effect.mapError(work, answerOf);
