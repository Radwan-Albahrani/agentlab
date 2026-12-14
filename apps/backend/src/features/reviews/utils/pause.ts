// Pull requests whose author asked for no more re-reviews when they push (control.ts): paused until someone asks for the
// review again (a chat message, the hub's Review button or a hand-over, through ask.request/askOne).
import { save, state } from './host.ts';

export function isPaused(prId: string): boolean {
  return (state.review_paused ?? []).includes(prId);
}

export function pause(prIds: readonly string[]): void {
  const held = new Set(state.review_paused);
  for (const id of prIds) {
    held.add(id);
    delete state.review_pushes?.[id]; // what a push was waiting on no longer matters
  }
  state.review_paused = [...held];
  save();
}

// Asked for again: re-reviews follow its pushes once more, and the wait on an earlier push is over (this review sees the newest).
export function resume(prId: string): void {
  if (isPaused(prId)) {
    state.review_paused = (state.review_paused ?? []).filter((id) => id !== prId);
    save();
  }
  if (state.review_pushes && prId in state.review_pushes) {
    delete state.review_pushes[prId];
    save();
  }
}
