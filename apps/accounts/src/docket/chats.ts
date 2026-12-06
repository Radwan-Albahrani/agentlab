// The agent's T3 chats as Docket's runs use them (tests replace them).
import type { Ctx } from '../ctx.ts';
import * as t3 from '../t3.ts';

export type ChatRuns = t3.ChatRuns;

export interface Chats {
  start(
    project: string,
    title: string,
    message: string,
    fast?: boolean | 'standard',
  ): Promise<{ thread: string } | { error: string }>;
  send(thread: string, message: string): Promise<boolean>;
  running(thread: string): Promise<boolean>; // a run of it has no finished status yet
  runs(thread: string): Promise<ChatRuns>; // what T3's database shows of its runs and its workers'
  stop(thread: string): Promise<void>; // asks T3 to stop it: whether it did, only runs() shows
  escalate?(thread: string): Promise<void>; // its next turns on the agent's default model
  activity(thread: string): Promise<number>; // when it or a chat it started last showed activity (epoch s, 0: never)
}

// What a read of T3 saw of a chat (`name`: "the chat", "the review chat"), in words for a run's history.
export function seen(name: string, thread: string, runs: ChatRuns): string {
  if (runs.going.length) {
    const own = runs.going.find((r) => r.thread === thread);
    const workers = runs.going.length - (own ? 1 : 0);
    const parts = [
      own ? `${name} (status ${own.status || 'unset'})` : '',
      workers ? `${workers} chat(s) it started` : '',
    ];
    return `T3 still shows running: ${parts.filter(Boolean).join(' and ')}`;
  }
  return runs.last ? `T3 shows ${name}'s run settled (status ${runs.last})` : `T3 shows no run of ${name}`;
}

export function realChats(ctx: Ctx): Chats {
  return {
    start: (project, title, message, fast = false) => t3.startChat(ctx, project, title, message, fast),
    send: (thread, message) => t3.sendChat(ctx, thread, message),
    running: (thread) => Promise.resolve(t3.chatRunning(ctx, thread)),
    runs: (thread) => Promise.resolve(t3.chatRuns(ctx, thread)),
    stop: async (thread) => {
      await t3.interrupt(ctx, thread);
    },
    activity: (thread) => Promise.resolve(t3.chatActivity(ctx, thread)),
    escalate: async (thread) => {
      const selection = t3.defaultSelection(ctx);
      if (selection) await t3.configure(ctx, thread, selection);
    },
  };
}
