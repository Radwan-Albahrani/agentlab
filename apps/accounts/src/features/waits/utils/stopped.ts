// What T3 says of the chats a usage limit stopped, and when each one's "continue" is due.
import { z } from 'zod';
import { toMs } from '@agentlab/platform/utils/time';

export const AFTER_RESET_MS = 60_000; // a minute's leeway: the pool's minutes are rounded
export const UNKNOWN_MS = 3_600_000; // nothing says when it resets: an hour after the stop

// One chat a usage limit stopped, as `agent-t3 limited` lists it (epoch seconds).
export interface Stopped {
  thread: string;
  title: string;
  run: string;
  stopped: number;
  resets_at: number | null;
}

const Limited = z.array(
  z.object({
    thread: z.string(),
    title: z.string().catch(''),
    run: z.string(),
    stopped: z.number(),
    resets_at: z.number().nullable().catch(null),
  }),
);

// The stopped chats in what agent-t3 said; undefined when it said nothing readable.
export function stoppedIn(said: unknown): Stopped[] | undefined {
  const parsed = Limited.safeParse(said);
  return parsed.success ? parsed.data : undefined;
}

// {run: why its chat is settled} in what agent-t3 said; undefined when it said nothing readable.
export function settledIn(said: unknown): Record<string, string> | undefined {
  const parsed = z.record(z.string(), z.string()).safeParse(said);
  return parsed.success ? parsed.data : undefined;
}

// A minute after the limit resets, or an hour and a minute after the stop when nothing says when (ms).
export function dueMsOf(s: Stopped): number {
  return (s.resets_at === null ? toMs(s.stopped) + UNKNOWN_MS : toMs(s.resets_at)) + AFTER_RESET_MS;
}
