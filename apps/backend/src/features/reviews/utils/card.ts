// The batch's card and each colleague's status line: how a pull request in the batch reads, edited in place as its review moves.
import type { Counts } from '@agentlab/platform/companion';
import { plural } from '@agentlab/platform/utils/text';
import { say } from '@agentlab/platform/chat/when';
import { chat } from '@/features/channels/index.ts';
import type { Asker, ReviewBatch, ReviewEntry } from './shapes.ts';
import { reviewState } from '@/features/reviews/review.machine.ts';
import { askerName, askers, batch, run, stackLine, stacksNow, VERDICTS, verdictOf, type Verdict } from './batch.ts';
import type { HeadFacts } from '@/features/conversations/index.ts';
import { config, head, save, taskOf } from './host.ts';
import { tell } from './tell.ts';
import { jobState } from './queue.ts';
import { slotHeld } from './slots.ts';
import { short as clip } from '@/core/utils/text.ts';
import { short } from './read.ts';

type Standing = Pick<HeadFacts, 'phase' | 'status'>;

// Where one review stands in the phase model: queued and reviewing are the companion at work, a wait on someone is a stall
// (a colleague reads it, so it names who), a verdict is how it ended.
async function standing(e: ReviewEntry): Promise<Standing> {
  const st = look(e);
  const owner = chat.name(config.owner());
  if (st === 'queued') {
    const job = await jobState(e);
    const detail =
      job.state === 'retrying' && job.nextTryAt
        ? `Queued · trying again at ${say(job.nextTryAt, 'near')}`
        : `Queued · ${job.ahead ? `${job.ahead} ahead` : 'next up'}`;
    return { phase: 'drafting', status: { detail } };
  }
  if (st === 'reviewing') {
    const bits = ['Reviewing', ...(e.began ? [`started ${say(e.began, 'near')}`] : [])];
    const n = taskOf(e.task ?? '')?.workers_said ?? 0;
    if (n) bits.push(`${plural(n, 'reviewer')} on it`);
    return { phase: 'drafting', status: { detail: bits.join(' · ') } };
  }
  if (st === 'waiting') {
    return { phase: 'stalled', status: { why: `Waiting for ${owner} to answer a question from the review` } };
  }
  if (st === 'signin') return { phase: 'stalled', status: { why: `Waiting for ${owner} to sign in again` } };
  if (st === 'paused') {
    const when = e.paused ? `resumes at ${say(e.paused, 'near')}` : 'resumes when it resets';
    return { phase: 'stalled', status: { why: `Paused for the usage limit · ${when}` } };
  }
  const at = say(e.ended ?? null, 'near');
  if (st === 'failed') return { phase: 'failed', status: { at } };
  if (st === 'stopped') return { phase: 'done', status: { at, ended: 'stopped' } };
  const [mark, label] = VERDICTS[st as Verdict];
  return { phase: 'done', status: { at, detail: label, mark } };
}

// A colleague's live status line for a review.
export async function progress(e: ReviewEntry): Promise<string> {
  return head({ kind: 'review', me: config.NAME, ...(await standing(e)) }).note;
}

// Edit a colleague's status line when it changed; true if it did.
export async function statusLine(e: ReviewEntry, a: Asker): Promise<boolean> {
  const line = await progress(e);
  if (!a.msg || line === a.shown) return false;
  a.shown = line;
  await chat.update(a.channel, a.msg, `Reviewing ${short(e.id ?? '')}`, { md: a.md, note: line });
  return true;
}

export async function keepPosted(): Promise<void> {
  for (const e of run()) {
    // who asked, on the task too (reviews started before it was recorded there)
    const t = taskOf(e.task ?? '');
    if (!t) continue;
    t.review ??= {};
    const r = t.review;
    r.asked_by ??= [];
    const mine = r.asked_by;
    for (const a of askers(e)) if (!mine.includes(a.user)) mine.push(a.user);
  }
  let changed = false;
  for (const e of run()) for (const a of askers(e)) if (await statusLine(e, a)) changed = true; // every line
  if (changed) save();
}

// --- the batch: every review asked for while others are queued or running; it ends when all finished. It has one card
// message, edited as its reviews move; each finished review replies in the card's thread.

// A PR's state on the batch card: [emoji, label], in the order the card lists them.
type Look = 'waiting' | 'signin' | 'reviewing' | 'paused' | 'queued' | 'changes' | 'failed' | 'stopped' | 'approved';
const LOOK: Readonly<Record<Look, readonly [string, string]>> = {
  waiting: [':raised_hand:', 'waiting for you'],
  signin: [':double_vertical_bar:', 'waiting for you to sign in again'],
  reviewing: [':arrows_counterclockwise:', 'reviewing'],
  paused: [':double_vertical_bar:', 'paused'],
  queued: [':hourglass_flowing_sand:', 'queued'],
  changes: [':octagonal_sign:', 'changes requested'],
  failed: [':x:', 'failed'],
  stopped: [':black_square_for_stop:', 'stopped'],
  approved: [':white_check_mark:', 'approved'],
};
const LOOK_ORDER = Object.keys(LOOK) as Look[];

// paused for sign-in.
export function look(e: ReviewEntry): Look {
  const s = reviewState(e.state);
  if (s === 'paused' && e.signin) return 'signin';
  const t = taskOf(e.task ?? '');
  if (s === 'paused' && t && slotHeld(t)) return 'queued'; // held over the cap: it waits for a slot as a queued one
  return s === 'asked' ? 'waiting' : s;
}

export const NO_COUNTS: Counts = { findings: 0, blocking: 0, open: 0, open_blocking: 0, qa: '' };

// One PR's short line on the card; the details are in its reply in the thread. Exported for tests.
export function line(e: ReviewEntry): string {
  const st = look(e);
  const [icon, base] = LOOK[st];
  let label = base;
  const c = e.counts ?? NO_COUNTS;
  if (st === 'changes' && c.blocking + c.open_blocking) label += ` · ${c.blocking + c.open_blocking} blocking`;
  else if (st === 'approved' && c.findings + c.open) label += ` · ${plural(c.findings + c.open, 'finding')}`;
  const pr = `[#${(e.id ?? '').split('#').at(-1)}](${e.link || e.url})`;
  const names = askers(e)
    .map((a) => askerName(a))
    .join(', ');
  const asker = names ? ` · for ${names}` : '';
  return `${icon} ${pr}${e.title ? ` ${clip(e.title, 40)}` : ''} · ${label}${asker}`;
}

// When the paused reviews can go on: the latest reset time any of them gave, or null.
export function resetOf(prs: readonly ReviewEntry[]): number | null {
  const times = prs.map((e) => e.paused).filter((x): x is number => Boolean(x));
  return times.length ? Math.max(...times) : null;
}

// Every review in the batch ended and no stack has more to come.
export function finished(b: ReviewBatch): boolean {
  const prs = b.prs ?? [];
  return prs.length > 0 && !stacksNow().length && prs.every((e) => verdictOf(e));
}

// [text, md, note] of the batch card. Exported for tests.
export function cardOf(b: ReviewBatch): [string, string, string] {
  const prs = b.prs ?? [];
  const stacks = b === batch() ? stacksNow() : []; // the stacks under review belong to the live batch
  const done = prs.every((e) => verdictOf(e)) && !stacks.length;
  const title = `${done ? 'Reviewed' : 'Reviewing'} ${plural(prs.length, 'pull request')}`;
  const n = new Map<Look, number>();
  for (const e of prs) n.set(look(e), (n.get(look(e)) ?? 0) + 1);
  const count = (l: Look): number => n.get(l) ?? 0;
  const reset = resetOf(prs);
  const parts: [string, number][] = [
    ['done', count('approved') + count('changes')],
    ['waiting for you', count('waiting')],
    ['waiting for you to sign in again', count('signin')],
    [reset ? `paused until ${say(reset, 'near')}` : 'paused for the usage limit', count('paused')],
    ['reviewing', count('reviewing')],
    ['queued', count('queued')],
    ['failed', count('failed')],
    ['stopped', count('stopped')],
  ];
  const bits = parts.filter(([, c]) => c).map(([label, c]) => `${c} ${label}`);
  const ordered = [...prs].sort((x, y) => LOOK_ORDER.indexOf(look(x)) - LOOK_ORDER.indexOf(look(y)));
  const summary = [...ordered.map(line), ...stacks.map(stackLine)].join('\n');
  let phase: Standing['phase'] = 'drafting';
  let status: Standing['status'] = {};
  let hint = '';
  if (done) {
    phase = 'done';
    status = { at: say(null, 'day') };
  } else if (count('signin')) {
    phase = 'stalled';
    status = { why: "The agent's sign-in expired · each review carries on by itself once you sign in again" };
  } else if (count('paused')) {
    phase = 'stalled';
    status = { why: 'Paused for the usage limit · the agent says "continue" to each a minute after it resets' };
  } else if (b !== batch()) {
    hint = 'Continued in T3 · results follow in the thread';
  } else {
    hint = `Up to ${config.reviewSlots()} run at a time · questions and results follow in the thread`;
  }
  const subject = `${title}${bits.map((x) => ` · ${x}`).join('')}`;
  const h = head({ kind: 'review', me: config.NAME, topic: subject, summary, phase, status, hint });
  return [[title, ...bits].join(' · '), h.md, h.note];
}

let showing: Promise<void> = Promise.resolve();

// Post the batch card, or edit it in place (edits don't notify); one at a time, so a card is posted once.
export async function show(of: ReviewBatch | null = batch()): Promise<void> {
  const next = showing.then(async () => {
    const b = of;
    if (!b?.prs?.length) return;
    const [text, md, note] = cardOf(b);
    if (b.card) await chat.update(b.channel ?? '', b.card, text, { md, note });
    else b.card = await tell(b.channel ?? '', b.thread ?? null, null, text, md, note);
  });
  showing = next.catch(() => {});
  await next;
}

// A batch whose card the chat app refused: post it again.
export async function tidy(): Promise<void> {
  const b = batch();
  if (b && !b.card) await show();
}

export function doneMd(e: ReviewEntry): string {
  const [icon, label] = VERDICTS[e.state as Verdict];
  const title = e.title ? `: ${e.title}` : '';
  return `${icon} **${label}** · [${e.id}](${e.link})${title}${e.detail ? `\n${e.detail}` : ''}`;
}
