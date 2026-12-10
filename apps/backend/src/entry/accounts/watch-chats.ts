// The watches' chats on the agent's T3 (a watch's own chat is a Docket chat; its checks run in read-only ones of the
// "Watch checks" project). Only this entry reaches T3, so the watches feature takes the chats as `WatchChats`.
import { APPROVAL_REQUIRED, checksRoot } from '@agentlab/t3';
import { Effect } from 'effect';
import type { WatchChats } from '../../features/watches/index.ts';
import type { Ctx } from './ctx.ts';

const t3 = <A, E>(work: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(work);

export function realWatchChats(ctx: Ctx): WatchChats {
  const client = () => ctx.t3.client(); // per call: a test that moves T3 is followed
  return {
    approvalMode: APPROVAL_REQUIRED,
    checksRoot: () => checksRoot(ctx.paths.state),
    open: (project, title, primer) =>
      t3(
        client()
          .startCheck(checksRoot(ctx.paths.state), project, title, primer)
          .pipe(Effect.catch((e) => Effect.succeed({ error: e.why }))),
      ),
    mode: (thread) => t3(client().mode(thread)),
    hold: (thread) => t3(client().setMode(thread, APPROVAL_REQUIRED)),
    ask: (thread, message, schema) =>
      t3(
        client()
          .ask(thread, message, schema)
          .pipe(
            Effect.map((runId) => ({ runId })),
            Effect.catch((e) => Effect.succeed({ error: e.why })),
          ),
      ),
    status: (runId) => t3(client().runStatus(runId)),
    pending: (thread) => t3(client().pending(thread)),
    respond: (thread, requestId, decision) => t3(client().respond(thread, requestId, decision)),
    output: (runId) => t3(client().submitted(runId)),
    compacted: (thread) => t3(client().compacted(thread)),
    settle: (thread) => t3(client().settle(thread)),
    standard: async (thread) => {
      const t3Client = client();
      const resolved = await t3(t3Client.tiers);
      if (!resolved) throw new Error('T3 reports no model');
      await t3(t3Client.configure(thread, { instanceId: resolved.instance, model: resolved.tiers.standard.model }));
    },
    model: (thread) => t3(client().model(thread)),
  };
}
