// How a review ends and how the batch follows its reviews there: each entry closed on the card and in the thread, the
// colleague who asked told, the one reminder to a chat that ended without handing the review over, reviews that run again
// after their batch ended, and the batch's wrap-up.
import { prUrl } from '@agentlab/core/pull-rules';
import { say } from '@agentlab/platform/chat/when';
import { stamp } from '@agentlab/platform/utils/time';
import { chat } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import type { Outcome, Task } from '@/features/tasks/index.ts';
import type { Asker, ReviewBatch, ReviewEntry } from './shapes.ts';
import { batchJob } from '@/features/reviews/jobs.ts';
import { moveReview, reviewState, type ReviewState } from '@/features/reviews/review.machine.ts';
import {
  askerName,
  askers,
  batch,
  batchOf,
  endedBatches,
  entryOfTask,
  keepEnded,
  threadOf,
  VERDICTS,
  verdictOf,
  type Verdict,
} from './batch.ts';
import { doneMd, finished, NO_COUNTS, resetOf, show, statusLine } from './card.ts';
import { config, COMP, jobs, keyOf, log, machine, prompts, reviewOf, save, state } from './host.ts';
import { now, OFF } from './lookup.ts';
import { publishing, tellAuthor, verdictFrom } from './posted.ts';
import { batchIdOf } from './queue.ts';
import { NUDGE } from './prompts.ts';
import { short as clip } from '@/core/utils/text.ts';
import { short } from './read.ts';

// Close a review's entry: edit the card, and reply in the batch thread unless the batch's done message will say it (a
// batch of one); thread: [channel, ts] of a review whose batch already ended; running: its chat still runs in T3 (a stop
// that did not take), so it stays in the owner's list.
export async function finish(
  e: ReviewEntry,
  verdict: ReviewState,
  detail = '',
  link = '',
  thread: [string, string | null] | null = null,
  running = false,
): Promise<void> {
  if (!e.state) e.state = 'reviewing'; // a re-run from the thread after its batch ended: its own entry
  e.state = moveReview(e.state, verdict);
  Object.assign(e, { detail, link: link || e.url, ended: now() });
  delete e.paused;
  delete e.signin;
  const t = state.tasks[e.task ?? ''];
  if (verdict !== 'asked' && t?.thread) {
    // its checkouts go now (a question keeps them)
    const res = await t3.release(t.thread);
    if (!res.ok) log.warn('worktree release failed:', e.id, t3.replyText(res));
    // out of the owner's way in T3, as a finished watch's chat is
    if (!running) {
      const settled = await t3.settle(t.thread);
      if (!settled.ok) log.warn('settling the finished review chat failed:', e.id, t3.replyText(settled));
    }
  }
  const asked = e.asked;
  delete e.asked;
  if (asked) await chat.react(asked.channel, asked.ts, 'eyes', true);
  for (const a of askers(e)) {
    await statusLine(e, a);
    if (verdict !== 'asked' && a.told !== verdict) {
      // a question to the owner isn't an end
      a.told = verdict;
      await chat.react(a.channel, a.ts, 'eyes', true);
      await tellAsker(e, a);
    }
  }
  const b = batchOf(e);
  let where = thread;
  if (where === null && b) {
    await show(b);
    // a live batch of one says it in its done message; an ended batch's wrap-up is already out
    if ((b.prs ?? []).length > 1 || b !== batch()) where = [b.channel ?? '', threadOf(b)];
  }
  if (where && verdict !== 'asked') {
    // a question is its own message
    const prs = b?.prs ?? [];
    const done = prs.filter((x) => verdictOf(x)).length;
    await chat.post(where[0], where[1], `${e.id}: ${VERDICTS[verdict as Verdict][1].toLowerCase()}`, {
      md: doneMd(e),
      note: prs.length > 1 ? `${done} of ${prs.length} reviews done` : null,
    });
  }
  save();
}

// The colleague who asked hears how it ended, in their thread; what went wrong stays with the owner.
async function tellAsker(e: ReviewEntry, asker: Asker): Promise<void> {
  const name = short(e.id ?? '');
  const verdict = e.state as Verdict;
  let md: string;
  let plain: string;
  if (verdict === 'approved' || verdict === 'changes') {
    md = doneMd(e);
    plain = `${VERDICTS[verdict][1]} · ${e.detail ?? ''}`.replace(/[ ·]+$/, '');
  } else if (e.detail === OFF) {
    md = OFF;
    plain = OFF;
  } else {
    md = `${VERDICTS[verdict][0]} The review of [${name}](${e.url}) ${verdict}; ${chat.name(config.owner())} has the details.`;
    plain = VERDICTS[verdict][1];
  }
  const posted = await chat.post(
    asker.channel,
    asker.thread,
    `Review of ${name}: ${VERDICTS[verdict][1].toLowerCase()}`,
    {
      md,
    },
  );
  COMP.sent({
    source: 'review',
    task: e.task,
    to: askerName(asker),
    title: `Review result for ${name}${posted ? '' : `: ${chat.APP()} refused it`}`,
    text: plain,
    link: chat.messageLink(asker.channel, posted),
    ok: posted !== null,
  });
}

// [verdict, detail] of a review task that stopped without publishing; reminded: it was sent NUDGE once.
export function ended(t: Task | undefined, reminded = false): [ReviewState, string] {
  const outcome = t ? machine.outcome(t) : '';
  if (outcome === 'stopped') return ['stopped', t?.pause_closed ? `${CANCELLED}${t.pause_closed}` : ''];
  if (outcome === 'asked') return ['asked', 'It asked you a question in the thread.'];
  if (outcome === 'failed') return ['failed', 'The agent run failed.'];
  const how = reminded ? ', even after a reminder' : '';
  return ['failed', `It ended without posting a review${how}.`];
}

// Send the review's chat NUDGE and follow the turn it starts; false when T3 refused it.
async function nudge(t: Task): Promise<boolean> {
  const r = reviewOf(t);
  const res = await t3.send(t.thread, NUDGE.replaceAll('{box}', prompts.outbox(t.outbox)));
  if (!res.ok) {
    log.warn('review nudge failed:', r.id, t3.replyText(res));
    return false;
  }
  const at = stamp();
  machine.beginTurn(t, 'system', 'thread');
  Object.assign(t, { burst_start: at, step_from: at, quiet_since: 0, last_status: '', last_status_at: 0, line: null });
  t.ended = '';
  log.info('review nudged to post', r.id);
  COMP.event('retry', `Reminded the review of ${r.id} to post`, { task: keyOf(t), detail: t.title });
  return true;
}

// The entry's one reminder, for a turn that ended without a hand-over; true when it went out.
async function remind(e: ReviewEntry, t: Task): Promise<boolean> {
  if (e.nudged || ['stopped', 'asked', 'failed'].includes(machine.outcome(t)) || !(await nudge(t))) return false;
  e.nudged = true;
  save();
  return true;
}

// A review's turn that no live batch entry follows (run again from its thread after its batch ended) gets an entry of
// its own, which followReruns ends like a batch's.
export function rerunEnded(task: Task, _outcome: Outcome, _completed: boolean): void {
  const r = reviewOf(task);
  const k = keyOf(task);
  state.review_reruns ??= [];
  const reruns = state.review_reruns;
  const open = [batch(), ...endedBatches()].flatMap((b) => (b?.prs ?? []).filter((e) => !verdictOf(e)));
  const followed = new Set([...open, ...reruns].map((e) => e.task));
  if (r.id && !r.published && !followed.has(k))
    reruns.push({ id: r.id, url: r.url ?? '', title: r.title ?? '', task: k });
}

export async function followReruns(): Promise<void> {
  const reruns = state.review_reruns ?? [];
  const each = [...reruns];
  for (const e of each) {
    const t = state.tasks[e.task ?? ''];
    if (t && (publishing.has(e.task ?? '') || machine.running(t) || (await remind(e, t)))) continue;
    reruns.splice(reruns.indexOf(e), 1);
    if (t) await finish(e, ...ended(t, Boolean(e.nudged)), '', [t.channel, t.thread_ts]);
  }
}

// The followed re-run of task k, taken off the list (publish closes it).
export function rerunOf(k: string): ReviewEntry | null {
  const reruns = state.review_reruns ?? [];
  const e = reruns.find((x) => x.task === k);
  if (!e) return null;
  reruns.splice(reruns.indexOf(e), 1);
  return e;
}

// A review its batch had as stopped that went on and published its verdict anyway (publish set its counts, then
// refused the verdict): the verdict stands, and the card, the thread, who asked and the author hear it now.
async function finishPublished(e: ReviewEntry, t: Task): Promise<void> {
  const r = reviewOf(t);
  const verdict = verdictFrom(e.counts ?? NO_COUNTS);
  const asked = new Set(askers(e).map((a) => a.user));
  await finish(e, verdict, r.summary ?? '', r.url ?? '');
  await tellAuthor(r, verdict, r.url ?? '', asked);
  log.info('review verdict recorded after a stop:', e.id, verdict);
}

// Follow the batch's reviews to their end; once all are done, the batch's job says so.
export async function settle(): Promise<void> {
  const b = batch();
  if (!b) return;
  if (await followBatch(b)) await show(b);
  await tellPaused(b);
  if (batch() === b && finished(b)) await jobs.enqueue(batchJob, { first: batchIdOf(b) }, { jobId: batchIdOf(b) });
}

// The batch's thread hears once that its reviews wait for sign-in, and once that they wait out the usage limit.
async function tellPaused(b: ReviewBatch): Promise<void> {
  const prs = b.prs ?? [];
  if (prs.some((e) => e.state === 'paused' && e.signin) && !b.signin_told) {
    b.signin_told = true;
    await chat.post(b.channel ?? '', threadOf(b), 'Waiting for you to sign in again', {
      md: ":double_vertical_bar: The agent's sign-in expired, so the reviews wait for you to sign in again; each carries on by itself once you do.",
    });
    save();
  }
  const limited = prs.some((e) => e.state === 'paused' && !e.signin);
  if (limited && !b.limit_told) {
    b.limit_told = true;
    const reset = resetOf(prs);
    const when = reset ? `at ${say(reset, 'near')}` : 'when the limit resets';
    const ts = await chat.post(b.channel ?? '', threadOf(b), 'Paused for the usage limit', {
      md: `:double_vertical_bar: Paused for the usage limit; reviews resume ${when}.`,
    });
    if (ts) b.limit_msg = ts;
    save();
  }
  // the owner cancelled the restart or settled the chat while it waited: the message says so, not a resume time
  const cancelled = prs.filter((e) => e.state === 'stopped' && e.detail?.startsWith(CANCELLED));
  if (b.limit_msg && !limited && cancelled.length) {
    const what = cancelled.length === 1 ? `The review of ${cancelled[0]?.id ?? ''}` : `${cancelled.length} reviews`;
    const why = cancelled[0]?.detail?.slice(CANCELLED.length) ?? '';
    await chat.update(b.channel ?? '', b.limit_msg, 'Cancelled', {
      md: `:black_square_for_stop: Cancelled: ${what} won't resume after the usage limit (${why}).`,
    });
    delete b.limit_msg;
    save();
  }
}

const CANCELLED = 'Cancelled: '; // an ended review's detail when its usage-limit wait was cancelled (ended)

// A failed or stopped review whose chat runs again (the owner continued it in T3): the card shows it reviewing and its
// thread hears it is back on.
export async function reopen(b: ReviewBatch, e: ReviewEntry): Promise<void> {
  const was = reviewState(e.state);
  e.state = moveReview(e.state, 'reviewing');
  delete e.detail;
  delete e.link;
  delete e.ended;
  if (was === 'asked') return; // the owner answered its question: the run goes on as before
  const [repo = '', number = ''] = (e.id ?? '').split('#');
  const pr = `[${e.id}](${e.url || prUrl({ repo, number: Number(number) })})`;
  await chat.post(b.channel ?? '', threadOf(b), `Back on it: ${e.id}`, {
    md: `:mag: **Back on it:** ${pr}${e.title ? ` ${clip(e.title, 60)}` : ''} runs again`,
  });
  for (const a of askers(e)) await statusLine(e, a);
  log.info('review runs again:', e.id);
  COMP.event('started', `Back on the review of ${e.id}`, { task: e.task ?? '', detail: 'it runs again in T3' });
  save();
}

// Follow batch b's reviews: reopen the ones that run again, keep the running ones' states current, and end the ones
// whose chat stopped; true when the card changed.
async function followBatch(b: ReviewBatch): Promise<boolean> {
  let changed = false;
  for (const e of b.prs ?? []) {
    const t = state.tasks[e.task ?? ''];
    if ((e.state === 'asked' || e.state === 'failed' || e.state === 'stopped') && t && machine.running(t)) {
      await reopen(b, e);
      changed = true;
    }
    const stopped = e.state === 'stopped';
    if (stopped && e.counts && t && !machine.running(t) && machine.outcome(t) !== 'stopped') {
      await finishPublished(e, t); // its verdict reached GitHub, but the state machine used to refuse it here
      continue;
    }
    if (verdictOf(e) || !e.task || publishing.has(e.task)) continue;
    if (t && machine.running(t)) {
      const paused = machine.paused(t);
      const next: ReviewState = machine.asking(t) ? 'waiting' : paused ? 'paused' : 'reviewing';
      if (e.state !== next) {
        e.state = moveReview(e.state, next);
        changed = true;
      }
      if (paused && e.paused !== (paused.resumes_at ?? 0)) {
        e.paused = paused.resumes_at ?? 0; // when it resumes, for the card
        changed = true;
      } else if (!paused && 'paused' in e) {
        delete e.paused;
        changed = true;
      }
      const signin = paused?.why === 'signin';
      if (signin !== Boolean(e.signin)) {
        if (signin) e.signin = true;
        else delete e.signin;
        changed = true;
      }
      continue;
    }
    if (t && (await remind(e, t))) continue;
    await finish(e, ...ended(t, Boolean(e.nudged)));
  }
  return changed;
}

// A batch that ended before ended batches were kept, rebuilt from its review tasks (they share its card's thread and
// message), so a review continued in T3 still updates the card that said it failed; null for a review without one.
function recoverBatch(k: string, t: Task): ReviewBatch | null {
  const card = t.trigger_ts;
  if (!card || !t.thread_ts) return null;
  const tasks = Object.entries(state.tasks).filter(
    ([, x]) => reviewOf(x).id && x.channel === t.channel && x.thread_ts === t.thread_ts && x.trigger_ts === card,
  );
  if (!tasks.some(([key]) => key === k)) return null;
  const prs = tasks
    .sort(([, x], [, y]) => x.start.localeCompare(y.start))
    .map(([key, x]): ReviewEntry => {
      const r = reviewOf(x);
      const [verdict, detail] = r.published ? [verdictFrom(r.counts ?? NO_COUNTS), r.summary ?? ''] : ended(x);
      return { id: r.id, url: r.url, title: r.title, task: key, state: verdict, detail, link: r.url, ended: now() };
    });
  const b: ReviewBatch = { channel: t.channel, thread: t.thread_ts === card ? null : t.thread_ts, card, prs };
  keepEnded(b);
  log.info('rebuilt an ended review batch for', reviewOf(t).id);
  return b;
}

// Reviews of ended batches whose chat runs again: each reopens on its batch's card and is followed to its end like a
// live one (published as usual, the card edited, the result in the thread).
export async function followEnded(): Promise<void> {
  const live = new Set((batch()?.prs ?? []).map((e) => e.task));
  for (const [k, t] of Object.entries(state.tasks)) {
    if (!reviewOf(t).id || live.has(k) || !machine.running(t) || entryOfTask(k)) continue;
    if ((state.review_reruns ?? []).some((e) => e.task === k)) continue; // followed as a re-run from its thread
    recoverBatch(k, t);
  }
  for (const b of endedBatches()) {
    if (await followBatch(b)) await show(b);
    await tellPaused(b);
  }
}

// The batch's one notifying end: top level in the DM for the hub, in the asking thread for a chat.
export async function wrapUp(b: ReviewBatch): Promise<void> {
  const prs = b.prs ?? [];
  const [only] = prs;
  if (only && prs.length === 1) {
    const label = VERDICTS[only.state as Verdict][1].toLowerCase();
    await chat.post(b.channel ?? '', b.thread ?? null, `Review of ${only.id}: ${label}`, { md: doneMd(only) });
    return;
  }
  const lines = prs.map((e) => {
    const [icon, label] = VERDICTS[e.state as Verdict];
    return `${icon} [${e.id}](${e.link}) · ${label.toLowerCase()}${e.detail ? ` · ${e.detail}` : ''}`;
  });
  const md = `:checkered_flag: **All ${prs.length} reviews done**\n${lines.join('\n')}`;
  await chat.post(b.channel ?? '', b.thread ?? null, `All ${prs.length} reviews done`, { md });
}
