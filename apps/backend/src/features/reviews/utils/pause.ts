// Pull requests whose author paused the companion's reviews of them (control.ts). A review of one that a colleague asks
// for in chat is declined until the author says to resume; the owner's own ask (the hub's Review button, a hand-over, their
// own message) lifts the pause (ask.request).
import { save, state } from './host.ts';

export function isPaused(prId: string): boolean {
  return (state.review_paused ?? []).includes(prId);
}

// What a colleague who asks for a paused PR's review hears.
export const pausedWhy = (prId: string): string =>
  `${prId} is paused at its author's request: they can say "resume reviews" to turn it back on`;

export function pause(prIds: readonly string[]): void {
  state.review_paused = [...new Set([...(state.review_paused ?? []), ...prIds])];
  save();
}

export function resume(prIds: readonly string[]): void {
  const left = (state.review_paused ?? []).filter((id) => !prIds.includes(id));
  if (left.length === (state.review_paused ?? []).length) return;
  state.review_paused = left;
  save();
}
