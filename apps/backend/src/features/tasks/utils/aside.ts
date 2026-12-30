// A colleague's words while the owner's turn runs: given to the running chat at once as theirs, without taking the turn
// over. They stay in the task's queue until a turn ends: answered by then they are done, else they get a turn of their own.
import { basename } from 'node:path';
import { briefs } from '@/features/briefs/index.ts';
import { chat } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import type { ItemState } from '@agentlab/core/companion-model';
import * as attachments from './attachments.ts';
import { config, isOwner, log } from './host.ts';
import { takenToT3 } from './in-t3.ts';
import * as ledger from './ledger.ts';
import { later } from './later.ts';
import * as machine from './lifecycle.ts';
import type { Queued, Task } from './shapes.ts';
import { keyOf, save } from './state.ts';

const giving = new Map<string, Promise<unknown>>();

// One at a time per task, so their messages arrive in the order they were written, each once.
export async function give(task: Task): Promise<void> {
  const k = keyOf(task);
  const mine = (giving.get(k) ?? Promise.resolve()).catch(() => undefined).then(() => giveWaiting(task));
  giving.set(k, mine);
  try {
    await mine;
  } catch (error) {
    log.warn('their message waits for the turn to end:', error);
  } finally {
    if (giving.get(k) === mine) giving.delete(k);
  }
}

// Only into a chat at work: a question box takes any message as its answer, and a quiet chat's turn is about to end.
async function atWork(task: Task, s: t3.Snapshot): Promise<boolean> {
  const busy = s.running || s.workers.some(([, , running]) => running);
  const waits = s.waiting && !['question', 'limit', 'restart'].includes(s.waiting.kind);
  return Boolean(busy || waits) && !s.requests.length && !(await t3.record(task.thread)).question;
}

// What can't be given now stays in the queue: the next pass tries again, and the turn's end at the latest.
async function giveWaiting(task: Task): Promise<void> {
  const waiting = (task.queue ?? []).filter((q) => !q.given && !isOwner(q.by));
  if (!waiting.length || !task.thread || !machine.ownersTurn(task) || machine.paused(task)) return;
  const s = await t3.snapshot(task.thread, '9999');
  if (!(await atWork(task, s))) return;
  // theirs must not hide that the owner typed the turn's latest ask: the approval hold hangs on it
  await takenToT3(task, s);
  if (machine.inT3(task) && s.typed !== null) machine.keepTyped(task, s.typed);
  save();
  for (const item of waiting) {
    const got = await attachments.fetched(item.files ?? [], task.outbox);
    const text = briefs.aside({
      owner: chat.nameForAgent(chat.owner(task.channel)),
      guest: chat.nameForAgent(item.by),
      text: chat.ask(item.text).trim(),
      reminder: task.case?.head === 'card',
      files: got.filter((a) => a.path).map((a) => `${config.AGENT_FILES}/${task.outbox}/${basename(a.path)}`),
      missing: got.filter((a) => !a.path).map((a) => `${a.name} (${a.note})`),
    });
    const at = Date.now();
    const res = await t3.send(task.thread, text);
    if (!res.ok) {
      log.info('their message waits for the turn to end:', t3.replyText(res));
      return;
    }
    item.given = at;
    save();
    await chat.react(task.channel, item.ts, 'eyes');
  }
}

const NO_ANSWER: ReadonlySet<ItemState> = new Set(['refused', 'failed', 'withdrawn', 'lost', 'dry_run']);

// Did the agent send the colleague anything since it was given this?
function answered(task: Task, q: Queued): boolean {
  const since = q.given;
  if (since === undefined) return false;
  return ledger
    .items(task)
    .some(
      (i) =>
        i.kind === 'message' &&
        !i.side &&
        (i.to === 'colleague' || i.to === 'thread') &&
        !NO_ANSWER.has(i.state) &&
        i.at >= since,
    );
}

// At a turn's end: what the agent answered leaves the queue, marked done.
export function dropAnswered(task: Task): void {
  const done = (task.queue ?? []).filter((q) => answered(task, q));
  if (!done.length) return;
  task.queue = (task.queue ?? []).filter((q) => !done.includes(q));
  save();
  later('mark their message answered', async () => {
    for (const q of done) await chat.reactDone(task.channel, q.ts);
  });
}
