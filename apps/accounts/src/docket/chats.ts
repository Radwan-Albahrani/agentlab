// The agent's T3 chats as Docket's runs use them (tests replace them).
import type { Ctx } from '../ctx.ts';
import * as t3 from '../t3.ts';

export interface Chats {
  start(
    project: string,
    title: string,
    message: string,
    fast?: boolean,
  ): Promise<{ thread: string } | { error: string }>;
  send(thread: string, message: string): Promise<boolean>;
  running(thread: string): Promise<boolean>; // a run of it has no finished status yet
  stop(thread: string): Promise<void>;
}

export function realChats(ctx: Ctx): Chats {
  return {
    start: (project, title, message, fast = false) => t3.startChat(ctx, project, title, message, fast),
    send: (thread, message) => t3.sendChat(ctx, thread, message),
    running: (thread) => Promise.resolve(t3.chatRunning(ctx, thread)),
    stop: async (thread) => {
      await t3.interrupt(ctx, thread);
    },
  };
}
