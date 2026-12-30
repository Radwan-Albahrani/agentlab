// When a chat a usage limit stopped is continued, and how soon a job that can't tell yet asks again: the one policy.
import type { Stopped } from './stopped.ts';

export const SCAN_MS = 60_000; // the scan of stopped chats, and the delay of a "continue" asked again
export const AFTER_RESET_MS = 60_000; // a minute's leeway: the pool's minutes are rounded
export const UNKNOWN_MS = 3_600_000; // nothing says when it resets: an hour after the stop

export const SIGNIN_LIMIT_MS = 86_400_000; // how long a chat waits for a new sign-in
export const BACK_BATCH = 3; // the chats continued per look once the internet is back, so the return is no stampede
export const AGED_MS = 86_400_000; // T3's `limited` read leaves older stops out (RECENT_MS): a wait kept goes on

// A minute after the limit resets, or an hour and a minute after the stop when nothing says when (ms).
export function dueMsOf(s: Stopped): number {
  return (s.resets_at ?? s.stopped + UNKNOWN_MS) + AFTER_RESET_MS;
}
