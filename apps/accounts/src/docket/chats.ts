// The agent's T3 chats as Docket's mention runs use them (tests replace them), on @agentlab/t3.
import type { ChatRuns, Model, Tree, Turn } from '@agentlab/t3';
import { Effect } from 'effect';
import type { Ctx } from '../ctx.ts';
import { t3, t3Of } from '../t3.ts';

export type { ChatRuns, Tree, Turn };
export type Sent = { ok: true } | { ok: false; why: string };

export interface Chats {
  // a new chat (fast: on T3's quick model; standard: on Sonnet when the default is Claude): its thread, or why not
  start(
    project: string,
    title: string,
    message: string,
    fast?: boolean | 'standard',
  ): Promise<{ thread: string } | { error: string }>;
  send(thread: string, message: string): Promise<Sent>; // not ok: why T3 did not take it
  running(thread: string): Promise<boolean>; // a run of it has no finished status yet
  runs(thread: string): Promise<ChatRuns>; // what T3's database shows of its runs and its workers'
  stop(thread: string): Promise<void>; // asks T3 to stop it: whether it did, only runs() shows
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

function modelOf(fast: boolean | 'standard' | undefined): { model?: Model } {
  if (fast === 'standard') return { model: { kind: 'standard' } };
  return fast ? { model: { kind: 'fast' } } : {};
}

export function realChats(ctx: Ctx): Chats {
  return {
    start: (project, title, message, fast) =>
      t3(
        t3Of(ctx)
          .start({ project, title, prompt: message, ...modelOf(fast) })
          .pipe(
            Effect.map((thread) => ({ thread })),
            Effect.catch((e) => Effect.succeed({ error: e.why })),
          ),
      ),
    send: (thread, message) =>
      t3(
        t3Of(ctx)
          .message(thread, message)
          .pipe(
            Effect.as<Sent>({ ok: true }),
            Effect.catch((e) => Effect.succeed<Sent>({ ok: false, why: e.why })),
          ),
      ),
    running: (thread) => t3(t3Of(ctx).running(thread)),
    runs: (thread) => t3(t3Of(ctx).runs(thread)),
    stop: (thread) => t3(t3Of(ctx).interrupt(thread)),
  };
}
