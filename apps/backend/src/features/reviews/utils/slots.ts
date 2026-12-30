// "Reviews at a time": the reviews queue's concurrency, and the review chats held over it until a slot is free.
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import type { Queue } from 'bullmq';
import { claim } from '@/core/utils/claim.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import type { Task } from '@/features/tasks/index.ts';
import { entryOfTask, run } from './batch.ts';
import { config, keyOf, log, machine, reviewOf, save, state, tasks } from './host.ts';
import { transition } from './lifecycle.ts';
import { onQueue, reviewsQueue } from './queue.ts';
import { SLOT_NUDGE } from './prompts.ts';

const RESUME_GRACE_MS = 2 * MINUTE_MS; // a "continue" to a held review may take this long before it is told again

let slots = { queue: null as Queue | null, n: 0 };

// "Reviews at a time": the reviews queue's global concurrency, set again whenever the hub's setting changed.
export async function useSlots(): Promise<void> {
  const want = config.reviewSlots();
  if (!onQueue() || (want === slots.n && reviewsQueue() === slots.queue)) return;
  await reviewsQueue().setGlobalConcurrency(want);
  slots = { queue: reviewsQueue(), n: want };
  log.info(`reviews at a time: ${want}`);
}

export function slotHeld(t: Task): boolean {
  return machine.paused(t)?.why === 'slot';
}

// When the usage limit the agent is on lets go (epoch ms), null when it is not on one: one of the companion's own chats
// waits out a limit that has yet to reset (it knows at once, before the agent's own wait is written), or the agent
// says it is paused (its waits and its account pool). A chat's limit that began before the agent's last sign-in is stale:
// a new login is a new account, so it holds nothing back.
export async function limitedUntil(at = Date.now(), fresh = false): Promise<number | null> {
  const signedIn = (await t3.loginChangedAt(fresh)) ?? 0;
  const own = Object.values(state.tasks).flatMap((t) => {
    const p = machine.running(t) ? machine.paused(t) : null;
    return p?.why === 'limit' && p.at >= signedIn ? [tasks.limitDue(p)] : [];
  });
  const agent = await t3.pausedUntil();
  const until = Math.max(0, agent ?? 0, ...own);
  return until > at ? until : null;
}

function byAge(a: Task, b: Task): number {
  return (a.turn?.at ?? 0) - (b.turn?.at ?? 0);
}

// Whether the chat's review gave up its slot while it waited on a linked machine: it goes on to its end without one.
function offSlot(t: Task): boolean {
  return Boolean(entryOfTask(keyOf(t))?.off_slot);
}

// The review chats working now, oldest first, whatever started them: running (a usage-limit or sign-in wait included,
// T3 or the companion wakes it there), not one waiting on an answer, not one held over the cap unless just told to go on,
// not one that gave up its slot.
export function working(at = Date.now()): Task[] {
  return Object.values(state.tasks)
    .filter((t) => reviewOf(t).id && machine.running(t) && !machine.asking(t) && !offSlot(t))
    .filter((t) => !slotHeld(t) || at - (machine.paused(t)?.told ?? 0) < RESUME_GRACE_MS)
    .sort(byAge);
}

// The review chats held over the cap and not told to go on yet, oldest first.
export function held(at = Date.now()): Task[] {
  return Object.values(state.tasks)
    .filter((t) => reviewOf(t).id && machine.running(t) && slotHeld(t))
    .filter((t) => at - (machine.paused(t)?.told ?? 0) >= RESUME_GRACE_MS)
    .sort(byAge);
}

// A review asked for while "Reviews at a time" is full waits for a slot, in the queue before its job starts: its entry says so.
export function slotsFull(): boolean {
  return working().length + held().length >= config.reviewSlots();
}

export function markSlotWaits(): void {
  const full = slotsFull();
  for (const e of run()) {
    if (e.task) continue;
    if (full && e.state === 'requested') transition(e, 'waiting', { why: 'slot' });
    else if (!full && e.state === 'waiting' && e.wait?.why === 'slot') transition(e, 'requested');
  }
}

// A running review chat beyond "Reviews at a time" is stopped with its helpers and held (paused 'slot').
async function holdOver(t: Task, at: number): Promise<void> {
  let helpers: string[] = [];
  try {
    const s = await t3.snapshot(t.thread, t.seen);
    // stopped before its run started, T3 holds the chat's queue and the message that continues it would never run
    if (s.running && !s.started) return;
    helpers = s.workers.filter(([, , busy]) => busy).map(([id]) => id);
  } catch {
    return; // T3 can't be read now: held on a later pass, never stopped half
  }
  machine.stopSent(t); // the interrupt this causes is no restart's cut
  const res = await t3.stop(t.thread);
  if (!res.ok) {
    machine.stopCleared(t);
    log.warn('holding a review over reviews at a time:', t.thread, t3.replyText(res).slice(0, 200));
    return;
  }
  for (const id of helpers) await t3.stop(id);
  machine.pause(t, at, null, null, 'slot');
  log.info('review held over reviews at a time:', reviewOf(t).id);
  const e = entryOfTask(keyOf(t));
  if (e) {
    transition(e, 'waiting', {
      why: 'slot',
      note: `more reviews were working than ${config.reviewSlots()} at a time; it carries on when one ends`,
    });
  }
}

// "Reviews at a time", whatever let a chat past it (a limit's resume, a restart, a job that lost its slot, a lowered
// setting): the working count is the one owner. The newest chats over the cap are held, and free slots go to held
// reviews oldest first, ahead of any review not started yet.
export async function keepSlots(): Promise<void> {
  const cap = config.reviewSlots();
  const at = Date.now();
  const over = working(at)
    .slice(cap)
    .filter((t) => !machine.paused(t)); // a limit's wait works nothing
  // each looked at again once in hand: the tasks' pass runs beside this one and may have moved it
  for (const t of over) {
    await claim(keyOf(t), async () => {
      if (machine.running(t) && !machine.paused(t)) await holdOver(t, at);
    });
  }
  let changed = over.length > 0;
  for (const t of held(at)) {
    if (working(at).length >= cap) break;
    await claim(keyOf(t), async () => {
      if (!machine.running(t) || !machine.paused(t)) return;
      changed = true;
      await goOn(t, at);
    });
  }
  if (changed) save(); // a save compares every task with what was written
}

async function goOn(t: Task, at: number): Promise<void> {
  machine.pauseTold(t, at);
  const res = await t3.send(t.thread, SLOT_NUDGE);
  if (!res.ok) {
    machine.pauseUntold(t);
    log.warn('telling a held review to go on:', t.thread, t3.replyText(res).slice(0, 200));
  }
}
