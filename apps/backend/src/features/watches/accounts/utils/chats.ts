// What a watch asks of T3 beyond Docket's chats (utils/chats.ts): its read-only check chats (each turn's answer held
// to a schema, the approvals it waits on, its runtime mode), and the models its own chat's turns run on. Tests replace
// it.
import { APPROVAL_REQUIRED, type Pending } from '@agentlab/t3';
import { Effect } from 'effect';
import type { Ctx } from '../../../../accounts/utils/ctx.ts';
import { t3, t3Of } from '../../../../accounts/t3.ts';

export type { Pending };
export { APPROVAL_REQUIRED };

export interface WatchChats {
  // a new check chat on the quick model, primed and held to approval-required mode; its model
  open(project: string, title: string, primer: string): Promise<{ thread: string; model: string } | { error: string }>;
  mode(thread: string): Promise<string>; // its runtime mode now
  hold(thread: string): Promise<void>; // back to approval-required mode
  ask(thread: string, message: string, schema: Record<string, unknown>): Promise<{ runId: string } | { error: string }>;
  status(runId: string): Promise<string>; // the run's status ('' when T3 shows none)
  pending(thread: string): Promise<Pending[]>;
  respond(thread: string, requestId: string, decision: 'accept' | 'decline'): Promise<void>;
  output(runId: string): Promise<unknown>; // the answer the run handed back, undefined when none
  compacted(thread: string): Promise<boolean>;
  settle(thread: string): Promise<void>;
  strongest(thread: string): Promise<void>; // the chat's next turns on the deep tier's model
  model(thread: string): Promise<string>; // the model its turns run on now
}

export function realWatchChats(ctx: Ctx): WatchChats {
  return {
    open: (project, title, primer) =>
      t3(
        t3Of(ctx)
          .startCheck(project, title, primer)
          .pipe(Effect.catch((e) => Effect.succeed({ error: e.why }))),
      ),
    mode: (thread) => t3(t3Of(ctx).mode(thread)),
    hold: (thread) => t3(t3Of(ctx).setMode(thread, APPROVAL_REQUIRED)),
    ask: (thread, message, schema) =>
      t3(
        t3Of(ctx)
          .ask(thread, message, schema)
          .pipe(
            Effect.map((runId) => ({ runId })),
            Effect.catch((e) => Effect.succeed({ error: e.why })),
          ),
      ),
    status: (runId) => t3(t3Of(ctx).runStatus(runId)),
    pending: (thread) => t3(t3Of(ctx).pending(thread)),
    respond: (thread, requestId, decision) => t3(t3Of(ctx).respond(thread, requestId, decision)),
    output: (runId) => t3(t3Of(ctx).submitted(runId)),
    compacted: (thread) => t3(t3Of(ctx).compacted(thread)),
    settle: (thread) => t3(t3Of(ctx).settle(thread)),
    strongest: async (thread) => {
      const client = t3Of(ctx);
      const resolved = await t3(client.tiers);
      if (!resolved) throw new Error('T3 reports no model');
      await t3(client.configure(thread, { instanceId: resolved.instance, model: resolved.tiers.deep.model }));
    },
    model: (thread) => t3(t3Of(ctx).model(thread)),
  };
}
