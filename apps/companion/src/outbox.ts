// The gate: the agent never sends anything itself. It writes items to outbox/<task>/send.json; each pass they are
// checked here and recorded in the ledger (ledger.ts), and each recorded item is a `deliver` job on the outbox queue
// that hands it to the one module acting on its type, so a chat app that is down is retried, never skipped. What
// became of each one is written back to outbox/<task>/receipts.json (ledger.receipts).
//
// send.json: one item or a list. Every item names its "type" (gate.ITEM_TYPES, or a synonym of the same meaning in
// gate.TYPE_ALIASES), and a message its "to"; the one default is the owner's own task's thread, for a message with no
// "to":
//   {"type": "message", "to": "<who>", "text": "...", "files": [...], "poll": {...}}
//        to: the colleague's or requester's name | "owner" | "thread" (gate.THREAD_WORDS) | "#channel" | a person's
//        name | [names] | "private" (a guest mention only: the conversation moves to a new thread in the asker's DM,
//        tasks.moveToPrivate)
//   {"type": "edit", "id": "<a message's id from receipts.json>", "text": "<the complete new text>"}
//   {"type": "approval", "action": "...", "details": "...", "reply": "<errands: for the requester once done>",
//    "files": [...]}
//   {"type": "withdraw", "why": "..."}                       takes back the approval waiting
//   {"type": "credential", "for", "service", "url", "username", "password", "note"}
//   {"type": "poll_change", "poll": "<id>", ...the fields that change}
//   {"type": "review", "prs": ["<pull request or stack links>"]}  hands them to the review queue (reviews.fromTask)
//   {"type": "escalate", "why": "..."}                      a chat on Sonnet hands on (tasks.escalate)
// review.json is a PR review's own hand-over (reviews.ts).
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { writeFileAtomic } from '@agentlab/platform/files';
import { replaceFile } from '@agentlab/platform/files/safe';
import { basename, join } from 'node:path';
import { defineJob, handle } from '@agentlab/platform/queue';
import type { Job } from 'bullmq';
import { z } from 'zod';
import * as attachments from './attachments.ts';
import * as cases from './cases.ts';
import * as chat from './chat/index.ts';
import { FILES, log, owner } from './config.ts';
import * as errands from './errands.ts';
import * as gate from './gate.ts';
import * as jobs from './jobs.ts';
import * as ledger from './ledger.ts';
import * as machine from './machine.ts';
import * as polls from './polls.ts';
import * as posts from './posts.ts';
import * as reviews from './reviews.ts';
import type { Item, ItemData, Json, Task } from './shapes.ts';
import { keyOf, reviewOf, state, taskChat, taskName } from './state.ts';
import * as tasks from './tasks.ts';
import { str } from '@agentlab/platform/chat/text';

export const OUTBOX = join(FILES, 'outbox');
const CHANNEL_ID = /^[CG][A-Z0-9]{6,}$/;

// Kinds whose item, once recorded, is acted on by a deliver job; the others act at once (withdraw, credential and
// escalate leave no item to key a job on, and a credential's password never goes into job data).
const DELIVERED: ReadonlySet<string> = new Set(['message', 'edit', 'approval', 'poll_change', 'review']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// The parsed JSON file, taken once: send.json deleted (it may hold a password; what it said lives on in the ledger),
// anything else moved aside. null if missing or still being written.
function takeFile(box: string, name: string): unknown {
  const path = join(box, name);
  if (!existsSync(path) || !statSync(path).isFile()) return null;
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (name === 'send.json') rmSync(path, { force: true });
  else replaceFile(path, join(box, `${name.slice(0, -5)}-${BigInt(Date.now()) * 1_000_000n}.json`));
  return data;
}

export async function tick(task: Task): Promise<void> {
  if (!task.outbox) return;
  const box = join(OUTBOX, task.outbox);
  const m = takeFile(box, 'send.json');
  const raw: unknown[] = m === null ? [] : Array.isArray(m) ? m : [m];
  for (const [i, one] of raw.entries()) {
    try {
      await take(task, box, one);
    } catch (error) {
      // what wasn't taken goes back for the next tick, unless the agent wrote a new send.json meanwhile
      if (!existsSync(join(box, 'send.json'))) writeFileAtomic(join(box, 'send.json'), JSON.stringify(raw.slice(i)));
      throw error;
    }
  }
  const r = Object.keys(reviewOf(task)).length ? takeFile(box, 'review.json') : null;
  if (typeof r === 'object' && r !== null && !Array.isArray(r)) reviews.handOver(task, box, r as Json);
}

// [target, label, problem] for a message's "to"; the target is one of the ledger's `to` values.
export function resolve(task: Task, to: unknown): [string, string, string] {
  const p = machine.party(task);
  if (Array.isArray(to)) {
    const names = to.map((x) => str(x).trim()).filter(Boolean);
    return names.length ? ['people', names.join(', '), ''] : ['', '', '"to" is an empty list'];
  }
  let t = str(to).trim();
  if (!t && p.kind === 'owner') t = 'thread'; // the owner's own task: its thread is where the reply goes anyway
  if (!t) return ['', '', `${gate.TO_HELP}; it is required`];
  const low = t.replace(/^@+/, '').toLowerCase();
  if (low === 'owner' || low === chat.name(owner()).toLowerCase()) return ['owner', chat.name(owner()), ''];
  if (p.kind === 'colleague' && (low === 'colleague' || low === chat.name(p.user).toLowerCase())) {
    return ['colleague', chat.name(p.user), ''];
  }
  if (p.kind === 'errand' && (low === 'requester' || low === chat.name(p.user).toLowerCase())) {
    return ['requester', chat.name(p.user), ''];
  }
  if (low === 'private' || low === 'dm') {
    if (!chat.isGuest(task.channel))
      return ['', '', '"private" only moves a guest mention into a DM; this conversation is not one'];
    return ['private', chat.name(p.user), ''];
  }
  if (gate.THREAD_WORDS.includes(low)) {
    if (p.kind === 'colleague' && machine.caseMode(task) === 'private') {
      return ['', '', `"thread" is ${chat.name(p.user)}'s thread here: write their name as "to"`];
    }
    return ['thread', 'this thread', ''];
  }
  if (t.startsWith('#') || CHANNEL_ID.test(t) || chat.channels().some((c) => c.id === t)) {
    return ['channel', t.startsWith('#') ? t : chat.channelRef(t), ''];
  }
  return ['people', t, ''];
}

// One item from the agent: checked and recorded; a recorded one goes on as a deliver job.
export async function take(task: Task, box: string, raw: unknown): Promise<void> {
  if (!isRecord(raw)) {
    ledger.add(task, 'message', 'refused', { note: 'an item must be a JSON object' });
    return;
  }
  const [kind, problem] = gate.itemType(raw);
  if (problem) {
    ledger.add(task, 'message', 'refused', { text: str(raw['text']).slice(0, 300), note: problem });
    return;
  }
  if (kind === 'withdraw') {
    await errands.withdraw(task, str(raw['why']).trim().slice(0, 300));
    return;
  }
  if (kind === 'credential') {
    await errands.askCredential(task, raw);
    return;
  }
  if (kind === 'escalate') {
    await tasks.escalate(task, str(raw['why']).trim().slice(0, 200));
    return;
  }
  const it = record(task, box, kind, raw);
  if (it && DELIVERED.has(it.kind) && it.state === 'received') await enqueue(task, it);
}

// The item in the ledger, refused at once when it can't go; null for a kind this does not record.
function record(task: Task, box: string, kind: string, raw: Record<string, unknown>): Item | null {
  if (kind === 'review') {
    const links = raw['prs'];
    return ledger.add(task, 'review', null, { text: Array.isArray(links) ? links.map(str).join(' ') : str(links) });
  }
  const text = str(raw['text']).trim().slice(0, 3000);
  const files = (Array.isArray(raw['files']) ? raw['files'] : [])
    .map(str)
    .filter((f) => f.trim())
    .map((f) => basename(f));
  if (kind === 'message') {
    const [target, label, problem] = resolve(task, raw['to']);
    const fields: ItemData = { to: target, label, text, files };
    if (isRecord(raw['poll'])) fields.poll = raw['poll'];
    if (raw['to'] !== undefined && raw['to'] !== null) fields.raw_to = raw['to'] as ItemData['raw_to'];
    const it = ledger.add(task, 'message', null, fields);
    attachments.check(it, box); // each file ready or held, from here on
    if (problem || (!text && !files.length && !raw['poll'])) {
      ledger.move(task, it, 'refused', problem || 'it has no text and no files');
    }
    return it;
  }
  if (kind === 'edit') {
    return ledger.add(task, 'edit', null, { ref: str(raw['id']).trim().replace(/^#+/, ''), text, files });
  }
  if (kind === 'approval') {
    const it = ledger.add(task, 'approval', null, {
      action: str(raw['action']).trim().slice(0, 500),
      details: str(raw['details']).trim().slice(0, 3000),
      reply: str(raw['reply']).trim().slice(0, 3000),
      text,
      files,
    });
    if (!it.action) ledger.move(task, it, 'refused', 'an approval needs an "action"');
    return it;
  }
  if (kind === 'poll_change') {
    return ledger.add(task, 'poll_change', null, { ref: str(raw['poll']), change: raw, text, files });
  }
  return null;
}

// --- the deliver job: one recorded item acted on --------------------------------------------------------------------

const DeliverData = z.object({ task: z.string(), item: z.string() });

export const deliverJob = defineJob({
  queue: jobs.QUEUES.outbox,
  name: 'deliver',
  schema: DeliverData,
  title: (d) => {
    const task = state.tasks[d.task];
    const it = task ? ledger.get(task, d.item) : undefined;
    return `${DELIVER_WORDS[it?.kind ?? 'message']} from ${taskName(d.task)}`;
  },
  link: (d) => taskChat(d.task),
});

// What delivering each kind of the agent's item does, in words.
const DELIVER_WORDS: Record<Item['kind'], string> = {
  in: 'Take in a message',
  final: 'Post the final answer',
  message: 'Send a message',
  edit: 'Edit a sent message',
  approval: 'Ask for your approval',
  credential: 'Ask for a credential',
  poll_change: 'Change a poll',
  review: 'Start a PR review',
};

// The deliver job of a ledger item: queueing it again is a no-op (a job id holds no ':').
export function deliverId(taskKey: string, item: string): string {
  return `deliver-${taskKey.replace(/[^\w.-]/g, '-')}-${item}`;
}

async function enqueue(task: Task, it: Item): Promise<void> {
  const k = keyOf(task);
  await jobs.enqueue(deliverJob, { task: k, item: it.id }, { jobId: deliverId(k, it.id) });
}

const serial = new Map<string, Promise<unknown>>();

// A task's items go in the order the agent wrote them: each waits for the one before it here.
async function inOrder(k: string, fn: () => Promise<void>): Promise<void> {
  const mine = (serial.get(k) ?? Promise.resolve()).catch(() => undefined).then(fn);
  const tail = mine.catch(() => undefined);
  serial.set(k, tail);
  try {
    await mine;
  } finally {
    if (serial.get(k) === tail) serial.delete(k);
  }
}

async function runDeliver(d: z.output<typeof DeliverData>, job: Job): Promise<void> {
  const task = state.tasks[d.task];
  const it = task ? ledger.get(task, d.item) : undefined;
  if (!task || it?.state !== 'received') return; // gone, or already acted on: never twice
  const box = join(OUTBOX, task.outbox);
  try {
    await act(task, box, it);
  } catch (error) {
    // act() may have moved the item before it failed
    if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1) && (it.state as string) === 'received') {
      ledger.move(task, it, 'failed', (error instanceof Error ? error.message : str(error)).slice(0, 300));
    }
    throw error;
  }
}

jobs.register(handle(deliverJob, (d, job) => inOrder(d.task, () => runDeliver(d, job))));

// A deliver job of the task still waiting, retrying or running: its turn's last words wait for it, so the chat reads
// in the order the agent wrote (Python sent the items in the same pass, before it looked at the turn).
export async function delivering(task: Task): Promise<boolean> {
  if (!jobs.queues().length) return false; // inline: delivered already
  const k = keyOf(task);
  for (const it of ledger.items(task)) {
    if (!DELIVERED.has(it.kind) || it.state !== 'received') continue;
    const st = await jobs.queue(jobs.QUEUES.outbox).getJobState(deliverId(k, it.id));
    if (st !== 'completed' && st !== 'failed' && st !== 'unknown') return true;
  }
  return false;
}

tasks.holdTurnEnd(delivering);

// A recorded item to the module that acts on its kind.
async function act(task: Task, box: string, it: Item): Promise<void> {
  if (it.kind === 'message') {
    await message(task, it);
  } else if (it.kind === 'edit') {
    await posts.offer(task, it);
  } else if (it.kind === 'approval') {
    await errands.askApproval(task, it, box);
  } else if (it.kind === 'review') {
    const [queued, problems] = await reviews.fromTask(task, (it.text ?? '').split(' ').filter(Boolean));
    ledger.move(task, it, queued.length ? 'applied' : 'refused', problems.join('; ').slice(0, 300));
  } else if (it.kind === 'poll_change') {
    const problem = await polls.change(it.change ?? {}, task);
    ledger.move(task, it, problem ? 'refused' : 'applied', problem);
  }
}

// A checked message (its attachments ready or held) to the module that sends it to its "to".
async function message(task: Task, it: Item): Promise<void> {
  const to = it.to ?? '';
  if (to === 'colleague') {
    await cases.deliver(task, it);
  } else if (to === 'owner' || to === 'thread') {
    let ch = task.channel;
    let tts: string | null = task.thread_ts;
    if (to === 'owner') {
      // the owner's own ask in a group: its thread in their private chat, not the group
      [ch, tts] = !task.case && !chat.isDm(task.channel) ? await cases.ownerDm(task) : await cases.ownerPlace(task);
    }
    const held = attachments.held(it);
    const text = it.text ?? '';
    const md = text + (held ? `\n:no_entry: Held back: ${held}` : '');
    if (attachments.ready(it).length) await attachments.upload(it, [[ch, tts]], md || null);
    else if (md) await chat.post(ch, tts, text.slice(0, 150) || 'Files', { md });
    ledger.move(task, it, 'sent');
  } else if (to === 'requester') {
    await errands.offerReply(task, it);
  } else if (to === 'private') {
    await tasks.moveToPrivate(task, it);
  } else {
    await posts.offer(task, it);
  }
  log.info('outbox item', it.id, it.kind, to, it.state);
}

// First start after the Python companion: a send.json it had not taken yet is taken now (its items become deliver
// jobs), and an item it recorded but stopped before acting on (still "received", not one waiting for the turn's end)
// goes as a deliver job. A review.json it had moved aside was handed over already: reviews.ts resumes that, never this.
// Idempotent by job id. -> the deliver job ids queued for recorded items.
export async function migrateUnsent(): Promise<string[]> {
  const queued: string[] = [];
  for (const task of Object.values(state.tasks)) {
    if (!task.outbox) continue;
    const box = join(OUTBOX, task.outbox);
    for (const it of ledger.items(task)) {
      if (DELIVERED.has(it.kind) && it.state === 'received' && !it.after) {
        await enqueue(task, it);
        queued.push(deliverId(keyOf(task), it.id));
      }
    }
    if (existsSync(join(box, 'send.json'))) await tick(task);
  }
  return queued;
}
