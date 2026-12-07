// The agent's T3 chats as Docket's runs use them (tests replace them).
import type { Pick } from '@agentlab/review/triage';
import type { Turn } from '@agentlab/t3db/turns';
import type { Ctx } from '../ctx.ts';
import * as t3 from '../t3.ts';

export type ChatRuns = t3.ChatRuns;
export type Sent = t3.Sent;
export type { Turn };

export interface Chats {
  start(
    project: string,
    title: string,
    message: string,
    fast?: boolean | 'standard' | Pick, // a pick: the review ladder's model and effort for the chat
    tree?: t3.Tree, // the chat runs in a worktree T3 makes and keeps
  ): Promise<{ thread: string } | { error: string }>;
  // a chat for `key`: the one a cut-off start made since `since` (epoch s), else a new one
  startKeyed(
    key: string,
    since: number,
    project: string,
    title: string,
    message: string,
    fast?: boolean | 'standard' | Pick,
    tree?: t3.Tree,
  ): Promise<{ thread: string } | { error: string }>;
  send(thread: string, message: string): Promise<Sent>; // not ok: why T3 did not take it
  dispatch(thread: string, key: string, message: string): Promise<Sent>; // once per key, however often it is sent
  landed(keys: readonly string[]): Promise<Set<string>>; // the keys whose message T3 has
  turn(thread: string): Promise<Turn>; // the chat's turn as T3's database shows it
  restarted(): number; // when the running T3 server started (epoch s, 0: unknown)
  running(thread: string): Promise<boolean>; // a run of it has no finished status yet
  runs(thread: string): Promise<ChatRuns>; // what T3's database shows of its runs and its workers'
  stop(thread: string): Promise<void>; // asks T3 to stop it: whether it did, only runs() shows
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
    start: (project, title, message, fast, tree) => t3.startChat(ctx, project, title, message, fast ?? false, tree),
    startKeyed: (key, since, project, title, message, fast, tree) =>
      t3.startKeyed(ctx, key, since, project, title, message, fast ?? false, tree),
    send: (thread, message) => t3.sendChat(ctx, thread, message),
    dispatch: (thread, key, message) => t3.dispatchChat(ctx, thread, key, message),
    landed: (keys) => Promise.resolve(t3.landedKeys(ctx, keys)),
    turn: (thread) => Promise.resolve(t3.chatTurn(ctx, thread)),
    restarted: () => t3.serverStarted(ctx),
    running: (thread) => Promise.resolve(t3.chatRunning(ctx, thread)),
    runs: (thread) => Promise.resolve(t3.chatRuns(ctx, thread)),
    stop: async (thread) => {
      await t3.interrupt(ctx, thread);
    },
    activity: (thread) => Promise.resolve(t3.chatActivity(ctx, thread)),
  };
}
