// Work started now and finished in the background (what the Python ran on a thread of its own): a listener that posts
// to a chat app, a slow part of a button's handler. Every failure is logged once per change, never dropped; tests and
// shutdown wait for all of it with settled(). Durable or retried work is a queue job instead (jobs.ts).
import { Failing } from '@agentlab/log';
import { log } from './config.ts';

const failing = new Failing(log);
const running = new Set<Promise<void>>();

// fn() under a guard: a failure logs '<label> failed: ...', the next success after one '<label> works again'.
export async function guarded(label: string, fn: () => unknown): Promise<void> {
  try {
    await fn();
    failing.worked(label);
  } catch (error) {
    failing.failed(label, error);
  }
}

export function later(label: string, fn: () => unknown): void {
  const p = guarded(label, fn).finally(() => running.delete(p));
  running.add(p);
}

// Wait until everything started with later() (and what it started) is done.
export async function settled(): Promise<void> {
  while (running.size) await Promise.all(running);
}
