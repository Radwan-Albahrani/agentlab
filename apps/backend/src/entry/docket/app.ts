// The service put together: the HTTP app people reach through the hub, its changes feed, and what each job does.
import { serveFeed, type Allowed, type FeedApi } from '@agentlab/platform/changes';
import { CallError, invoke } from '@agentlab/core';
import { Effect } from 'effect';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { notify } from '@agentlab/core/docket-notify';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Ctx } from '@/entry/docket/ctx.ts';
import type { DispatchData } from './defs.ts';
import type { Workers } from '@/entry/docket/queue.ts';
import { unreached, type LinksApi } from '@/features/agent-link/index.ts';
import { registerRoutes, type RouteDeps } from './routes.ts';
import { log } from '@/entry/docket/legacy/issues.ts';
import { callMissed, callSent, mergeOkRan, stuckRan } from '@/features/runs/index.ts';

// `feed`: what changed, for the hub alone (the listener the hub reaches; never the published port's).
export function buildApp(
  ctx: Ctx,
  deps: RouteDeps,
  links?: LinksApi,
  feed?: { api: FeedApi; allowed: Allowed },
): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1 << 20 });
  useContracts(app);
  app.get('/healthz', () => Promise.resolve({ ok: true, links: links?.states() ?? {} }));
  registerRoutes(app, ctx, deps);
  if (feed) serveFeed(app, feed.api, feed.allowed);
  return app;
}

// One call to an agent over its live link (none: unreachable, and the job tries again).
export async function callAgent(ctx: Ctx, links: LinksApi, d: DispatchData): Promise<void> {
  const agent = await Effect.runPromise(
    Effect.mapError(links.clientOf(d.agent), (error) => new CallError(0, error.message, '')),
  );
  switch (d.call) {
    case 'steer': {
      const { taken } = await agent.steer(d.input);
      if (taken) log(ctx, d.issue, 'steered', d.input.by, '', '', d.input.text.slice(0, 200));
      return;
    }
    case 'runMention':
      await agent.runMention(d.input);
      return;
    case 'startRun':
      await agent.startRun(d.input);
      return;
    case 'decide':
      await agent.decide(d.input);
      return;
    case 'stopRun':
      await agent.stopRun(d.input);
      return;
  }
}

export function workers(ctx: Ctx, links: LinksApi, hub: string): Workers {
  const linear = ctx.services.linearJobs;
  return {
    call: async (d) => {
      await callAgent(ctx, links, d);
      callSent(ctx, d);
    },
    unreached: (d, reason) => unreached(ctx, d, reason),
    missed: (d, why) => {
      callMissed(ctx, d, why);
    },
    mergeOk: (runId, by) => mergeOkRan(ctx, runId, by),
    notify: async (d) => {
      const unread = await Effect.runPromise(ctx.services.inboxNotices.unreadOf(ctx, d.person));
      await invoke(
        notify,
        { person: d.person, kind: d.kind, issue: d.issue, board: d.board, unread },
        { base: hub, timeoutMs: 15_000 },
      );
    },
    linearSync: (board) => Effect.runPromise(linear.sync(board)),
    linearPush: (board, issue) => Effect.runPromise(linear.push(board, issue)),
    linearImport: (board, last, progress) =>
      Effect.runPromise(linear.import(board, last, (done, total) => Effect.promise(() => progress(done, total)))),
    linearRepair: (board, progress) =>
      Effect.runPromise(linear.repair(board, (done, total) => Effect.promise(() => progress(done, total)))),
    linearResync: (board) => Effect.runPromise(linear.resync(board)),
    runStuck: (runId) => {
      stuckRan(ctx, runId);
    },
  };
}
