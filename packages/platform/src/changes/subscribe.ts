// Following a service's changes feed, the reader's side: one stream kept open for as long as the reader runs, resumed
// from the last seq it got (Last-Event-ID) after a drop, with a backoff while the service is down. One wide event per
// connection: from where, how many changes came, and how it ended.
import { Effect, Schedule } from 'effect';
import { set, withLogger } from 'evlog/effect';
import { CHANGE_EVENT, ChangeEvent, CHANGES_STREAM_PATH, RESET_EVENT } from '@agentlab/core/changes';
import { FeedUnreachable } from './errors.ts';

export interface Follower {
  change(event: ChangeEvent): void;
  reset(seq: number): void; // whatever the reader keeps of the service may be stale: refetch it all
  down(): void; // the stream is not open: nothing says what changes until it is again
}

export interface FollowOptions {
  fetch?: typeof fetch;
  retry?: Schedule.Schedule<unknown, FeedUnreachable>; // while it can't connect
  again?: Schedule.Schedule<unknown, void>; // after a stream the service ended
}

// 1 s, 2 s, 4 s ... at most 30 s apart
const RETRY = Schedule.min([Schedule.exponential('1 second'), Schedule.spaced('30 seconds')]);
const AGAIN = Schedule.spaced('1 second');

interface Frame {
  event: string;
  id: string;
  data: string;
}

// The server-sent frames in `text`, and what is left of a frame not ended yet.
export function frames(text: string): { frames: Frame[]; rest: string } {
  const parts = text.replaceAll('\r\n', '\n').split('\n\n');
  const rest = parts.pop() ?? '';
  const out: Frame[] = [];
  for (const part of parts) {
    const frame: Frame = { event: 'message', id: '', data: '' };
    for (const line of part.split('\n')) {
      if (line.startsWith(':')) continue;
      const at = line.indexOf(':');
      const field = at < 0 ? line : line.slice(0, at);
      const value = at < 0 ? '' : line.slice(at + 1).replace(/^ /, '');
      if (field === 'event') frame.event = value;
      else if (field === 'id') frame.id = value;
      else if (field === 'data') frame.data += frame.data ? `\n${value}` : value;
    }
    if (frame.data || frame.id) out.push(frame);
  }
  return { frames: out, rest };
}

// Follows `base`'s feed until interrupted; never fails.
export function follow(base: string, to: Follower, options: FollowOptions = {}): Effect.Effect<never> {
  const fetcher = options.fetch ?? fetch;
  let last: number | null = null;
  const connection = Effect.tryPromise({
    try: async (signal) => {
      const headers: Record<string, string> = { accept: 'text/event-stream' };
      if (last !== null) headers['last-event-id'] = String(last);
      const res = await fetcher(base + CHANGES_STREAM_PATH, { headers, signal });
      if (!res.ok || !res.body) throw new Error(`answered ${res.status}`);
      let got = 0;
      let buffer = '';
      const decoder = new TextDecoder();
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        const read = frames(buffer + decoder.decode(chunk, { stream: true }));
        buffer = read.rest;
        for (const f of read.frames) {
          const seq = Number(f.id);
          if (f.event === RESET_EVENT && Number.isInteger(seq)) {
            last = seq;
            to.reset(seq);
          } else if (f.event === CHANGE_EVENT) {
            const event = ChangeEvent.parse(JSON.parse(f.data));
            last = event.seq;
            got++;
            to.change(event);
          }
        }
      }
      return got;
    },
    catch: (e) => FeedUnreachable.of(`${base}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)),
  });
  const once = Effect.gen(function* connect() {
    yield* set({ changes: { from: last ?? -1 } });
    const got = yield* connection;
    yield* set({ changes: { got, ended: 'by the service' } });
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        to.down();
      }),
    ),
    withLogger('changes.follow', { fields: { changes: { upstream: base } } }),
  );
  return once.pipe(
    Effect.retry(options.retry ?? RETRY),
    Effect.ignore, // a retry schedule that ran out: logged, and followed again like a stream that ended
    Effect.repeat(options.again ?? AGAIN),
    Effect.flatMap(() => Effect.never),
  );
}
