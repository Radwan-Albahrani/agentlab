// A watch's states without Zod, so the web app can use them too (the machines are apps/accounts/src/features/watches/*.machine.ts).
export const WATCH_STATES = [
  'mapping',
  'validating',
  'armed',
  'waiting_release',
  'watching',
  'hit',
  'fixing',
  'paused_rollback',
  'needs_you',
  'done',
  'stopped',
  'expired',
] as const;
export type WatchState = (typeof WATCH_STATES)[number];

// The states a watch ends in: nothing moves it on from them.
export const WATCH_OVER: readonly WatchState[] = ['done', 'stopped', 'expired'];
export const watchOver = (state: WatchState): boolean => WATCH_OVER.includes(state);
