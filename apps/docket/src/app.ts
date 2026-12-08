// The service put together: the HTTP app people reach through the hub, its changes feed, and what each job does.
import { serveFeed, type Allowed, type FeedApi } from '@agentlab/platform/changes';
import { invoke } from '@agentlab/core';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { notify } from '@agentlab/core/docket-notify';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Ctx } from './ctx.ts';
import { unreadOf } from './inbox.ts';
import type { DispatchData } from './jobs/defs.ts';
import type { Workers } from './jobs/queue.ts';
import type { Links } from './link/dialer.ts';
import { linearBoards, pull, push, repair, runImport, type LinearDeps } from './linear/sync.ts';
import { registerRoutes, type RouteDeps } from './routes.ts';
import { log } from './history.ts';
import { mergeOkRan, startMissed } from './runs.ts';
import { stuckRan } from './stuck.ts';
import { unreached } from './unreached.ts';

// `feed`: what changed, for the hub alone (the listener the hub reaches; never the published port's).
export function buildApp(
  ctx: Ctx,
  deps: RouteDeps,
  links?: Links,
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
export async function callAgent(ctx: Ctx, links: Links, d: DispatchData): Promise<void> {
  const agent = links.clientOf(d.agent);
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

export function workers(ctx: Ctx, links: Links, linear: LinearDeps, hub: string): Workers {
  return {
    call: (d) => callAgent(ctx, links, d),
    unreached: (d, reason) => unreached(ctx, d, reason),
    missed: (d) => {
      if (d.call === 'startRun') startMissed(ctx, d.input.runId);
    },
    mergeOk: (runId, by) => mergeOkRan(ctx, runId, by),
    notify: async (d) => {
      await invoke(
        notify,
        { person: d.person, kind: d.kind, issue: d.issue, board: d.board, unread: unreadOf(ctx, d.person) },
        { base: hub, timeoutMs: 15_000 },
      );
    },
    linearSync: async (board) => {
      await pull(ctx, linear, board);
    },
    linearPush: (board, issue) => push(ctx, linear, board, issue),
    linearImport: async (board, last, progress) => {
      await runImport(ctx, linear, board, last, progress);
    },
    linearRepair: async (board, progress) => {
      await repair(ctx, linear, board, progress);
    },
    linearResync: async (board) => {
      if (linearBoards(ctx).includes(board)) await ctx.jobs.linearRepair(board); // its sync was turned off meanwhile
    },
    runStuck: (runId) => {
      stuckRan(ctx, runId);
    },
  };
}
