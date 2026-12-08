// Work started now and finished in the background, logged as the companion (@agentlab/platform/chat/later): a
// listener that posts to a chat app, a slow part of a button's handler. Durable or retried work is a queue job instead
// (jobs.ts).
import * as background from '@agentlab/platform/chat/later';
import { log } from './config.ts';
import { touched } from './flush.ts';
import * as t3 from './t3.ts';

export const settled = background.settled;

// Whatever the work changed is written once it ends.
function touching(fn: () => unknown): () => Promise<unknown> {
  return async () => {
    try {
      return await fn();
    } finally {
      touched();
    }
  };
}

// The agent away for a restart is no failure of the work that reached it: it tries again on its next pass.
function whileAway(fn: () => unknown): () => Promise<void> {
  return async () => {
    try {
      await fn();
    } catch (error) {
      if (!(await t3.restarting(error))) throw error;
    }
  };
}

export function guarded(label: string, fn: () => unknown): Promise<void> {
  return background.guarded(log, label, whileAway(touching(fn)));
}

export function later(label: string, fn: () => unknown): void {
  background.later(log, label, whileAway(touching(fn)));
}

const REFUSED = /ECONNREFUSED|ConnectionRefused|Unable to connect/i;

// A call to a service that is restarting (a deploy restarts the channels service and the hub): tried again for up to
// `tries` × `waitMs` before it counts as failed, so a deploy logs no error for it. Other errors go straight through.
export async function whenReachable<T>(
  fn: () => Promise<T>,
  tries = 10,
  waitMs = 3000,
  sleep: (ms: number) => Promise<unknown> = Bun.sleep,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const said = `${(error as { code?: string }).code ?? ''} ${(error as Error).message}`;
      if (attempt >= tries || !REFUSED.test(said)) throw error;
      await sleep(waitMs);
    }
  }
}
