// What the Docket service may ask of this agent over the link (hello, an @mention, a run's start, an answer, a stop, a
// steer) and what the agent tells it each time it links in: its companions, its repositories and the runs it owes.
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import { existsSync } from 'node:fs';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { records as companions } from '@/features/companions/index.ts';
import { MentionsService } from '@/features/mentions/index.ts';
import { NotWaiting, RunsService } from '@/features/runs/index.ts';
import { WatchesService } from '@/features/watches/index.ts';
import { WorkspaceService } from '@/features/workspace/index.ts';
import { AgentLinkAgentClient, type ToDocket } from './agent.client.ts';
import { AgentLinkMentionsJobs } from './mentions.jobs.ts';
import { AgentLinkRunsHostService } from './runs-host.service.ts';
import { saidOf } from './utils/chats.ts';

export class AgentLinkHandlersService extends Context.Service<
  AgentLinkHandlersService,
  {
    // what the Docket service knows of this agent's companions, its own chats' tools and its workspace's repositories
    readonly tell: (client: ToDocket) => Promise<void>;
  }
>()('agentlab/agent-link/AgentLinkHandlersService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const { link } = yield* AgentLinkAgentClient;
    const runs = yield* RunsService;
    const host = yield* AgentLinkRunsHostService;
    const mentions = yield* MentionsService;
    const mentionJobs = yield* AgentLinkMentionsJobs;
    const workspace = yield* WorkspaceService;
    const watches = yield* WatchesService;

    const tell = async (client: ToDocket) => {
      await client.companions({
        own: companions.ownTools(ctx),
        repos: await workspace.plain.repos(),
        companions: companions
          .list(ctx)
          .map((c) => ({ handle: c.handle, displayName: c.name, tools: c.tools, bot: c.container })),
      });
    };
    const refused = (error: unknown) =>
      error instanceof NotWaiting ? Effect.fail(refuse(409, error.why)) : Effect.fail(error);

    link.handlers = {
      hello: () => Promise.resolve({ agent: ctx.env.agentId }),
      chats: (input) =>
        run(
          Effect.gen(function* chats() {
            // with no database T3 lists no chat, which would read as every one deleted
            if (!existsSync(ctx.paths.t3Db)) return yield* Effect.fail(refuse(503, 'T3 has no database to read'));
            const found = yield* ctx.t3.client().retention(input.threads);
            return { chats: saidOf(input.threads, found) };
          }),
        ),
      runMention: (input) =>
        run(
          Effect.gen(function* runMention() {
            if (!mentions.fromOwner(input.comment.by))
              return yield* Effect.fail(refuse(403, "only this agent's owner starts its companions"));
            yield* mentions.dispatched(input);
            yield* mentionJobs.dispatch(input);
            return { ok: true as const };
          }),
        ),
      startRun: (input) =>
        run(
          Effect.gen(function* startRun() {
            // told before the service is answered: after a crash in between it sends the start again
            if (yield* runs.start(input)) yield* watches.fixResumed(input.runId);
            return { ok: true as const };
          }),
        ),
      watchMerged: (input) =>
        run(
          Effect.as(watches.start({ pr: input.pr, by: 'the board, as its work merged', once: true }), {
            ok: true as const,
          }),
        ),
      decide: (input) => run(runs.decide(input).pipe(Effect.catch(refused), Effect.as({ ok: true as const }))),
      stopRun: (input) => run(Effect.as(runs.stop(input.runId, input.by), { ok: true as const })),
      steer: (input) => run(Effect.map(runs.steer(input.runId, input.text, input.comment), (taken) => ({ taken }))),
    };
    link.connected = async (client) => {
      await tell(client);
      // reports held while it was down
      // and the cards not filed yet
      for (const p of await run(runs.pending)) {
        if (p.lane === 'link' || p.lane === 'file') await host.drain(p.runId, p.lane);
      }
      // runs that ended before Docket knew what they can go back to
      await run(runs.reportResumables).catch(() => undefined);
    };
    return { tell };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
