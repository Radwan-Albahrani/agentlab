// The clock on a running turn's thinking line, in code's words only. One ticker for every line, beside the passes: it
// steps the line most overdue, while the pass keeps seeing its chat run. Nothing of it is saved.
import { clockLine } from '@agentlab/core/channels';
import { after, type Timer } from '@agentlab/platform/io/time';
import { MINUTE_MS, SECOND_MS, epochMs } from '@agentlab/platform/utils/time';
import { chat } from '@/features/channels/index.ts';
import { now } from '@/core/utils/clock.ts';
import * as machine from './lifecycle.ts';
import type { Task } from './shapes.ts';
import { keyOf, state } from './state.ts';

export const GAP_MS = 3 * SECOND_MS; // between any two steps: at most 20 edits a minute, however many lines
export const CONFIRM_MS = 30 * SECOND_MS; // a chat last seen running longer ago than this stops its clock

// How often a line steps, by how long its turn has run.
function every(ran: number): number {
  if (ran >= 15 * MINUTE_MS) return MINUTE_MS;
  return ran >= 2 * MINUTE_MS ? 15 * SECOND_MS : 5 * SECOND_MS;
}

interface Clock {
  ts: string; // its line
  seen: number; // when the pass last saw the chat run
  stepped: number;
  step: number;
}

const clocks = new Map<string, Clock>(); // by task key
const flying = new Map<string, Promise<void>>(); // edits under way, by line
let timer: Timer | undefined;
let sent = 0; // when the last step went
let held = 0; // until when the chat app said to hold off

export function resetClocks(): void {
  timer?.cancel();
  timer = undefined;
  clocks.clear();
  flying.clear();
  sent = 0;
  held = 0;
}

// The pass saw the task's chat running, its line the plain thinking one.
export function confirmRunning(task: Task): void {
  const line = task.line;
  if (!line || !chat.ticks(line.ch)) return;
  const at = now();
  const clock = clocks.get(keyOf(task));
  if (clock?.ts === line.ts) {
    clock.seen = at;
    if (!timer) arm();
    return;
  }
  clocks.set(keyOf(task), { ts: line.ts, seen: at, stepped: at, step: 0 });
  arm();
}

export function stopClock(task: Task): void {
  clocks.delete(keyOf(task));
}

// Resolves once no step is on its way to the line: what writes a line next waits for it.
export function clockIdle(ts: string): Promise<void> {
  return flying.get(ts) ?? Promise.resolve();
}

function stillTicks(task: Task | undefined, clock: Clock, at: number): task is Task {
  const line = task?.line;
  if (!task || !line || line.ts !== clock.ts || line.own || at - clock.seen > CONFIRM_MS) return false;
  if (!machine.running(task) || machine.asking(task) || machine.paused(task)) return false;
  return chat.ticks(line.ch);
}

function dueAt(task: Task, clock: Clock, at: number): number {
  return clock.stepped + every(at - epochMs(task.burst_start));
}

// One beat: the most overdue line steps, if any is due. Its edit is not waited for.
export function beat(at = now()): void {
  let next: [Task, Clock, number] | null = null;
  for (const [k, clock] of clocks) {
    const task = state.tasks[k];
    if (!stillTicks(task, clock, at)) {
      clocks.delete(k);
      continue;
    }
    const due = dueAt(task, clock, at);
    if (!flying.has(clock.ts) && due <= at && (!next || due < next[2])) next = [task, clock, due];
  }
  if (next && at >= held && at - sent >= GAP_MS) step(next[0], next[1], at);
  arm();
}

function step(task: Task, clock: Clock, at: number): void {
  const line = task.line;
  if (!line) return;
  clock.stepped = at;
  sent = at;
  const words = clockLine(clock.step, Math.floor((at - epochMs(task.burst_start)) / MINUTE_MS));
  clock.step += 1;
  const edit = chat
    .tick(line.ch, line.ts, words)
    .then((waitMs) => {
      if (waitMs) held = now() + waitMs;
    })
    .catch(() => undefined) // a failed step is dropped: the next one is the retry
    .finally(() => {
      flying.delete(clock.ts);
      arm();
    });
  flying.set(clock.ts, edit);
}

// The timer for the next beat; none when there is nothing to tick.
function arm(): void {
  timer?.cancel();
  timer = undefined;
  const at = now();
  let due = Infinity;
  for (const [k, clock] of clocks) {
    const task = state.tasks[k];
    if (task && !flying.has(clock.ts)) due = Math.min(due, dueAt(task, clock, at));
  }
  if (due === Infinity) return; // an edit under way arms it again
  timer = after(Math.max(0, Math.max(due, sent + GAP_MS, held) - at), () => {
    beat();
  });
}
