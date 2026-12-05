// Work started now and finished in the background, logged as the companion (@agentlab/chat-adapters/later): a
// listener that posts to a chat app, a slow part of a button's handler. Durable or retried work is a queue job instead
// (jobs.ts).
import * as background from '@agentlab/chat-adapters/later';
import { log } from './config.ts';

export const settled = background.settled;

export function guarded(label: string, fn: () => unknown): Promise<void> {
  return background.guarded(log, label, fn);
}

export function later(label: string, fn: () => unknown): void {
  background.later(log, label, fn);
}
