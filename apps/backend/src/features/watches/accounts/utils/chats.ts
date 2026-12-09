// What a watch asks of T3 beyond Docket's chats (utils/chats.ts): its read-only check chats (each turn's answer held
// to a schema, the approvals it waits on, its runtime mode), and the models its own chat's turns run on. Tests replace
// it.
import { APPROVAL_REQUIRED, checksRoot, type Pending } from '@agentlab/t3';
import { Effect } from 'effect';
import type { Ctx } from '../../../../entry/accounts/ctx.ts';

const t3 = <A, E>(work: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(work);

export type { Pending };
export { APPROVAL_REQUIRED, checksRoot };

export interface WatchChats {
  // a new check chat in `project`, a folder inside the "Watch checks" T3 project (rooted at `checksRoot`), on the quick model,
  // primed and held to approval-required mode; its model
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
  standard(thread: string): Promise<void>; // the chat's next turns on the standard tier's model
  model(thread: string): Promise<string>; // the model its turns run on now
}

export function realWatchChats(ctx: Ctx): WatchChats {
  const client = () => ctx.t3.client(); // per call: a test that moves T3 is followed
  return {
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
