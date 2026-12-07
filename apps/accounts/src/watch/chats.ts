// What a watch asks of T3 beyond Docket's chats (docket/chats.ts): its read-only check chats (each turn's answer held
// to a schema, the approvals it waits on, its runtime mode), and the models its own chat's turns run on. Tests replace
// it.
import type { Ctx } from '../ctx.ts';
import * as t3 from '../t3.ts';

export type Pending = t3.Pending;
export const APPROVAL_REQUIRED = t3.APPROVAL_REQUIRED;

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
  strongest(thread: string): Promise<void>; // the chat's next turns on the strongest configured model
  model(thread: string): Promise<string>; // the model its turns run on now
}

export function realWatchChats(ctx: Ctx): WatchChats {
  return {
    open: (project, title, primer) => t3.startCheckChat(ctx, project, title, primer),
    mode: (thread) => Promise.resolve(t3.runtimeModeOf(ctx, thread)),
    hold: (thread) => t3.holdApproval(ctx, thread),
    ask: (thread, message, schema) => t3.askCheck(ctx, thread, message, schema),
    status: (runId) => Promise.resolve(t3.runStatus(ctx, runId)),
    pending: (thread) => Promise.resolve(t3.pendingRequests(ctx, thread)),
    respond: (thread, requestId, decision) => t3.respond(ctx, thread, requestId, decision),
    output: (runId) => Promise.resolve(t3.submitted(ctx, runId)),
    compacted: (thread) => Promise.resolve(t3.compacted(ctx, thread)),
    settle: (thread) => t3.settle(ctx, thread),
    strongest: async (thread) => {
      const selection = t3.strongestModel(ctx);
      if (!selection) throw new Error('T3 has no default model');
      await t3.configure(ctx, thread, selection);
    },
    model: (thread) => Promise.resolve(t3.chatModel(ctx, thread)),
  };
}
