// What the companion keeps and shows is written when its work changed it, not on a timer: every piece of background
// work and every job ends with `touched`, and the writer set by main saves the tasks and publishes the hub's rows once
// for all the changes of that moment.
import { log } from '../entry/companion/config.ts';

const SETTLE_MS = 50; // changes this close together are written once

let writer: (() => Promise<void>) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

// What writes (main sets it; tests leave it unset and write by hand).
export function writeWith(fn: (() => Promise<void>) | undefined): void {
  writer = fn;
  if (!fn && timer) clearTimeout(timer);
  if (!fn) timer = undefined;
}

// Something may have changed what is kept or shown: write it soon.
export function touched(): void {
  if (!writer || timer) return;
  timer = setTimeout(() => {
    timer = undefined;
    void writer?.().catch((error: unknown) => {
      log.warn('writing what changed failed:', error);
    });
  }, SETTLE_MS);
}
