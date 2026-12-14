// Joining the batch: a requested review is added to it and its colleague kept posted on it; a queued review nobody asked for
// that is no longer wanted leaves it.
import { prUrl } from '@agentlab/core/pull-rules';
import { chat } from '@/features/channels/index.ts';
import type { Asker, Origin, ReviewEntry } from './shapes.ts';
import { askers, batch, queuedEntry } from './batch.ts';
import { progress, show } from './card.ts';
import { finish } from './finish.ts';
import { config, head, notices, save, state, taskOf } from './host.ts';
import { jobIdFor, onQueue, origins, reviewsQueue } from './queue.ts';
import { short, type Queued } from './read.ts';
import { tell } from './tell.ts';

// A queued review no colleague asked for (a Docket hand-over's) that is no longer wanted: its job goes before it opens a
// chat, and the review ends stopped. False when there is none, or someone asked for it in chat.
export async function unqueue(prId: string, why: string): Promise<boolean> {
  const e = queuedEntry(prId);
  if (!e || askers(e).length) return false;
  return dropQueued(e, why);
}

// A queued review's job goes before it opens a chat, and the review ends stopped (whoever follows it hears why). False
// when its job is starting.
export async function dropQueued(e: ReviewEntry, why: string): Promise<boolean> {
  if (onQueue() && e.job) {
    const job = await reviewsQueue().getJob(e.job);
    if (job && (await job.isActive())) return false; // it is starting: stopped once it runs
    await job?.remove();
  }
  await finish(e, 'stopped', why);
  save();
  return true;
}

// Keep a colleague posted on a review: an "On it" message whose status line follows it, then the result.
export async function follow(e: ReviewEntry, origin: Origin, by: string, isNew = true): Promise<void> {
  const ch = origin.channel;
  const thr = origin.thread_ts;
  const name = short(e.id ?? '');
  const pr = `[${name}](${e.url})`;
  if (askers(e).some((a) => a.user === by)) {
    await tell(ch, thr, by, `Reviewing ${name}`, `:mag: Still on it: ${pr}. Updates are in your first thread.`);
    return;
  }
  const line = await progress(e);
  const { md } = head({
    kind: 'review',
    me: config.NAME,
    verb: isNew ? 'On it' : 'Already on it',
    topic: pr,
    name,
    phase: 'drafting',
  });
  const asker: Asker = {
    channel: ch,
    thread: thr,
    user: by,
    name: chat.name(by),
    ts: origin.trigger_ts,
    msg: null,
    md,
    shown: line,
  };
  e.for = [...askers(e), asker]; // before the post: a second ask meanwhile hears "Still on it"
  asker.msg = await chat.post(ch, thr, `Reviewing ${name}`, { md, note: line });
  const t = taskOf(e.task ?? '');
  if (t) {
    t.review ??= {};
    const r = t.review;
    r.asked_by ??= [];
    if (!r.asked_by.includes(by)) r.asked_by.push(by);
  }
}

// Add a requested review to the batch (a new batch goes in the owner's asking thread, else the owner's DM); jobId: the
// job it is (else a new one's).
export async function joinBatch(item: Queued, jobId: string | null = null): Promise<ReviewEntry> {
  const origin = item.origin;
  const by = origin?.by ?? null;
  let b = batch();
  if (!b) {
    const [ch, thread] =
      origin && !by
        ? [origin.channel, origin.thread_ts]
        : await notices.place(
            'review',
            null,
            origin?.channel ?? null,
            notices.about(origin?.channel ?? null, 'review', by, '', item.id),
          );
    b = { channel: ch, thread, card: null, prs: [] };
    state.review_batch = b;
  }
  const e: ReviewEntry = {
    id: item.id,
    url: prUrl(item),
    title: (state.pulls ?? []).find((p) => p.id === item.id)?.title ?? '',
    state: 'queued',
    job: jobId ?? jobIdFor(item),
  };
  if (!by || origin?.approved_by) e.by_owner = true;
  origins.set(e.job ?? '', origin);
  if (origin && !by) e.asked = { channel: origin.channel, ts: origin.trigger_ts }; // a colleague's 👀 goes with their follow
  (b.prs ??= []).push(e);
  if (origin && by) await follow(e, origin, by);
  await show();
  if (origin && !by && (origin.channel !== b.channel || origin.thread_ts !== b.thread) && b.card) {
    const link = chat.link(b.channel ?? '', b.card);
    const where = link ? `[the review batch](${link})` : 'the review batch';
    await chat.noteOnly(origin.channel, origin.thread_ts, `:mag: Added ${short(e.id ?? '')} to ${where}`);
  }
  return e;
}
