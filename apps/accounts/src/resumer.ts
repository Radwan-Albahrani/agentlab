// Starts chats a usage limit stopped, once the limit has reset, by saying "continue" (T3's own resume needs the
// provider to give the reset time, and an account pool's "Quota resets in 2h 37m" reaches T3 only as the chat's text).
// Which chats and when: `agent-t3 limited`. Every chat of the agent: the owner's, a companion's, a review's, a worker's.
//
// A scan each minute adds one delayed `resume` job per stopped run, due a minute after its limit resets (an hour after
// the stop when nothing says when). The job says "continue" when it is due, unless the chat was started again some
// other way first or is settled (`agent-t3 settled`: archived, deleted, marked settled, written in or run since; then
// it is dropped, saying why); a refused "continue" is tried again each minute, then given up. The hub lists these jobs
// as nudges, can send one at once, or cancel one: its job goes and its run is never nudged again (CANCELLED).
import { DelayedError, type Job, type Queue } from 'bullmq';
import { Effect } from 'effect';
import { z } from 'zod';
import type { Nudge } from '@agentlab/core/accounts';
import type { JobView } from '@agentlab/core/jobs';
import {
  add,
  cancelJob,
  cancelledJobs,
  forgetCancelled,
  PREFIX,
  recordCancelled,
  viewOf,
} from '@agentlab/platform/queue';
import type { Ctx } from './ctx.ts';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { MAX_TRIES, resume } from './queue.ts';
import { t3, t3Of } from './t3.ts';

export const AFTER_RESET_S = 60; // a minute's leeway: the pool's minutes are rounded
export const UNKNOWN_S = 3600; // nothing says when it resets: an hour after the stop
export const SCAN_MS = 60_000;
// What a stopped chat is told: a bare "continue" let a lead read its helpers' limit errors as failures and redo their
// work alone.
export const NUDGE =
  'Continue: the usage limit that stopped this chat has reset (agentlab restarts chats a limit stopped). Nothing ' +
  'failed: this chat and every helper it started (subagents, T3 child threads, delegated tasks) stopped only because ' +
  'of the limit. Pick up exactly where you left off. Before anything else, check each helper you started: T3 child ' +
  'threads are told to continue too, so wait for their reports as planned; start again, with the same brief, any ' +
  "subagent whose run ended on the limit error. Do not take a helper's work over yourself or treat it as failed " +
  'because of that error.';
export const DROPPED = 'started again before it was due';
export const SETTLED = 'settled: '; // a dropped nudge's note, before why its chat is settled
// {run: {data, at}}: the nudges the owner cancelled, as the Accounts app kept them before (carryOverCancelled)
export const CANCELLED = `${PREFIX}:resumer:cancelled`;

type ResumeData = z.output<typeof resume.schema>;
// {run: why its chat is settled} for these stopped runs; undefined when T3 could not say.
export type SettledOf = (runs: readonly string[]) => Promise<Record<string, string> | undefined>;

export interface Stopped {
  thread: string;
  title: string;
  run: string;
  stopped: number;
  resets_at: number | null;
}

const Limited = z.array(
  z.object({
    thread: z.string(),
    title: z.string().catch(''),
    run: z.string(),
    stopped: z.number(),
    resets_at: z.number().nullable().catch(null),
  }),
);

// The chats a usage limit stops now; undefined when T3 could not say.
export async function limited(ctx: Ctx): Promise<Stopped[] | undefined> {
  const parsed = Limited.safeParse(await t3(t3Of(ctx).limited).catch(() => undefined));
  return parsed.success ? parsed.data : undefined;
}

export async function settledNow(ctx: Ctx, runs: readonly string[]): Promise<Record<string, string> | undefined> {
  if (!runs.length) return {};
  const said = await t3(t3Of(ctx).settledRuns(runs)).catch(() => undefined);
  const parsed = z.record(z.string(), z.string()).safeParse(said);
  return parsed.success ? parsed.data : undefined;
}

const Cancelled = z.object({ data: resume.schema, at: z.number() });

// The queue's own Valkey connection, for the record of cancelled nudges beside its jobs.
export function valkey(queue: Queue) {
  return queue.getBackend().client;
}

// The nudges the owner cancelled, by run: the queue's own record of cancelled jobs (the Jobs page's cancel too).
export async function cancelledOf(
  queue: Queue,
  now = Date.now() / 1000,
): Promise<Map<string, z.output<typeof Cancelled>>> {
  const out = new Map<string, z.output<typeof Cancelled>>();
  for (const c of (await cancelledJobs(queue, now * 1000)).values()) {
    if (c.view.name !== resume.name) continue;
    const data = resume.schema.safeParse(c.data);
    if (data.success) out.set(data.data.run, { data: data.data, at: c.at / 1000 });
  }
  return out;
}

// The runs of this chat whose nudge the owner cancelled (the companion bridge's `restarts`).
export async function cancelledIn(queue: Queue, thread: string, now = Date.now() / 1000): Promise<string[]> {
  return [...(await cancelledOf(queue, now)).values()].filter((c) => c.data.thread === thread).map((c) => c.data.run);
}

// The record the Accounts app kept before the queue had its own (CANCELLED), carried over into it once.
export async function carryOverCancelled(queue: Queue): Promise<number> {
  const client = await valkey(queue);
  let moved = 0;
  for (const [run, text] of Object.entries(await client.hgetall(CANCELLED))) {
    let parsed;
    try {
      parsed = Cancelled.safeParse(JSON.parse(text) as unknown);
    } catch {
      continue;
    }
    if (!parsed.success) continue;
    const { data, at } = parsed.data;
    const view: JobView = {
      queue: queue.name,
      id: jobId(run),
      name: resume.name,
      title: resume.title(data),
      state: 'cancelled',
      attempt: 0,
      attempts: MAX_TRIES,
      nextTryAt: null,
      failedReason: null,
      progress: null,
      createdAt: at * 1000,
      finishedAt: at * 1000,
    };
    await recordCancelled(queue, jobId(run), { by: 'the owner', at: at * 1000, view, data });
    moved += 1;
  }
  await client.del(CANCELLED);
  return moved;
}

// A nudge of NUDGE: an idle chat starts at once (a queued run T3 keeps behind the paused turn doesn't block).
export function sayContinue(ctx: Ctx, thread: string): Promise<{ ok: boolean; detail: string }> {
  return t3(
    t3Of(ctx)
      .nudge(thread, NUDGE)
      .pipe(
        Effect.as({ ok: true, detail: '' }),
        Effect.catch((e) => Effect.succeed({ ok: false, detail: e.why })),
      ),
  );
}

export function dueOf(s: Stopped): number {
  return (s.resets_at ?? s.stopped + UNKNOWN_S) + AFTER_RESET_S;
}

export function jobId(run: string): string {
  return `resume-${run.replaceAll(':', '_')}`;
}

// One scan: a new stopped run gets its job unless the owner cancelled its nudge; a waiting job whose chat is no longer
// stopped, or is settled, runs now, and drops.
export async function scan(
  ctx: Ctx,
  queue: Queue,
  stopped: Stopped[] | undefined,
  settled: SettledOf = (runs) => settledNow(ctx, runs),
): Promise<void> {
  if (!stopped) return; // T3 could not say: change nothing
  const now = ctx.now();
  const cancelled = await cancelledOf(queue, now);
  for (const s of stopped) {
    if (cancelled.has(s.run)) continue;
    const due = dueOf(s);
    const data = {
      run: s.run,
      thread: s.thread,
      title: s.title,
      stopped: s.stopped,
      resetsAt: s.resets_at,
      due,
      by: 'schedule' as const,
    };
    await add(queue, resume, data, { jobId: jobId(s.run), delay: Math.max(0, (due - now) * 1000) });
  }
  const live = new Set(stopped.map((s) => s.run));
  const waiting: [Job, string][] = [];
  for (const job of await queue.getJobs(['delayed'])) {
    if (job.name !== resume.name) continue;
    const parsed = resume.schema.safeParse(job.data);
    if (!parsed.success) continue;
    if (live.has(parsed.data.run)) waiting.push([job, parsed.data.run]);
    else await job.promote();
  }
  const why = waiting.length ? await settled(waiting.map(([, run]) => run)) : {};
  for (const [job, run] of waiting) if (why?.[run]) await job.promote();
}

export type Outcome = { outcome: 'sent' } | { outcome: 'dropped'; note: string };

// The job asks again after the next scan, keeping its tries (BullMQ's DelayedError: no attempt is used).
export async function postpone(job: Job): Promise<never> {
  await job.moveToDelayed(Date.now() + SCAN_MS, job.token);
  throw new DelayedError();
}

export interface ResumeIO {
  stoppedNow?: () => Promise<Stopped[] | undefined>;
  settled?: SettledOf;
  send?: (thread: string) => Promise<{ ok: boolean; detail: string }>;
  later?: () => Promise<never>;
}

// The job: "continue" when the chat is still stopped and not settled; a refusal throws, so it is tried again. While T3
// can't say which chats are stopped or settled, a scheduled one waits (`later`, without using a try); the hub's
// "Nudge now" sends anyway.
export async function runResume(ctx: Ctx, data: ResumeData, io: ResumeIO = {}): Promise<Outcome> {
  const {
    stoppedNow = () => limited(ctx),
    settled = (runs) => settledNow(ctx, runs),
    send = (thread) => sayContinue(ctx, thread),
    later = () => Promise.reject(new Error('T3 could not say which chats are stopped')),
  } = io;
  const [stopped, why] = await Promise.all([stoppedNow(), settled([data.run])]);
  const reason = why?.[data.run];
  if (reason) return { outcome: 'dropped', note: `${SETTLED}${reason}` };
  if ((!stopped || !why) && data.by === 'schedule') return later();
  if (stopped && !stopped.some((s) => s.run === data.run)) return { outcome: 'dropped', note: DROPPED };
  const said = await send(data.thread);
  if (!said.ok) throw new Error(said.detail.slice(0, 200) || "T3 didn't take it");
  ctx.log.info(`resumer: ${data.thread} sent`);
  return { outcome: 'sent' };
}

const LISTED = ['delayed', 'waiting', 'active', 'completed', 'failed'] as const;
export const KEEP_S = 3 * 86400; // a nudge that is over is shown this long

// bull: the list the job was read from (asking for its state afterwards could see a later one than its fields).
export function nudgeOf(job: Job, bull: (typeof LISTED)[number]): Nudge | undefined {
  const parsed = resume.schema.safeParse(job.data);
  if (!parsed.success) return undefined;
  const d = parsed.data;
  const result: unknown = job.returnvalue;
  const outcome = isRecord(result) ? str(result['outcome']) : '';
  let state: Nudge['state'];
  let note = '';
  if (bull === 'completed') {
    state = outcome === 'dropped' ? 'dropped' : 'sent';
    note = isRecord(result) ? str(result['note']) : '';
  } else if (bull === 'failed') {
    state = 'gave_up';
    note = job.failedReason;
  } else if (job.attemptsMade > 0) {
    state = 'failed';
    note = job.failedReason;
  } else state = 'scheduled';
  return {
    run: d.run,
    thread: d.thread,
    title: d.title,
    stopped: d.stopped,
    resets_at: d.resetsAt,
    due: d.due,
    state,
    at: (job.finishedOn ?? job.processedOn ?? job.timestamp) / 1000,
    tries: job.attemptsMade,
    note,
    by: d.by,
  };
}

// Every nudge kept, newest stop first, for the hub.
export async function listing(queue: Queue, now = Date.now() / 1000): Promise<Nudge[]> {
  const byId = new Map<string, Nudge>();
  for (const bull of LISTED) {
    for (const job of await queue.getJobs([bull])) {
      if (job.name !== resume.name) continue;
      const n = nudgeOf(job, bull);
      if (n) byId.set(job.id ?? n.run, n); // a job that moved on while we looked is shown as it is now
    }
  }
  for (const [run, { data: d, at }] of await cancelledOf(queue, now)) {
    if (byId.has(jobId(run))) continue; // scheduled again
    byId.set(jobId(run), {
      run,
      thread: d.thread,
      title: d.title,
      stopped: d.stopped,
      resets_at: d.resetsAt,
      due: d.due,
      state: 'cancelled',
      at,
      tries: 0,
      note: '',
      by: d.by,
    });
  }
  const over = new Set(['sent', 'dropped', 'gave_up', 'cancelled']);
  return [...byId.values()]
    .filter((n) => !over.has(n.state) || now - n.at < KEEP_S)
    .sort((a, b) => b.stopped - a.stopped);
}

// When the agent's usage limit lifts, while one holds it (a resume job still waits for its time), else undefined.
export async function pausedUntil(queue: Queue, now: number): Promise<number | undefined> {
  const due: number[] = [];
  for (const job of await queue.getJobs(['delayed'])) {
    const parsed = resume.schema.safeParse(job.data);
    if (job.name === resume.name && parsed.success && job.attemptsMade === 0 && parsed.data.due > now) {
      due.push(parsed.data.due);
    }
  }
  return due.length ? Math.min(...due) : undefined;
}

// The hub's "Nudge now": a scheduled or failed nudge is sent at once; '' or why it was not.
export async function nudgeNow(ctx: Ctx, queue: Queue, run: string, waitMs = 100_000): Promise<string> {
  const job = await queue.getJob(jobId(run));
  const state = job ? await job.getState() : 'missing';
  if (!job || (state !== 'delayed' && state !== 'failed')) return 'nothing is waiting to be nudged there';
  const parsed = resume.schema.safeParse(job.data);
  if (!parsed.success) return 'nothing is waiting to be nudged there';
  await job.updateData({ ...parsed.data, by: 'hub', due: ctx.now() });
  if (state === 'failed') await job.retry('failed');
  else await job.promote();
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    await Bun.sleep(200);
    const now = await queue.getJob(job.id ?? '');
    const s = now ? await now.getState() : 'missing';
    if (now && s === 'completed') {
      const result: unknown = now.returnvalue;
      if (isRecord(result) && result['outcome'] === 'sent') return '';
      const note = isRecord(result) ? str(result['note']) : '';
      return note.startsWith(SETTLED)
        ? `the chat is settled (${note.slice(SETTLED.length)}); there's nothing to send`
        : "the chat went on before it; there's nothing to send";
    }
    if (now && (s === 'failed' || (s === 'delayed' && now.attemptsMade > 0)))
      return now.failedReason || "T3 didn't take it";
  }
  return 'it is being sent: look again in a moment';
}

type Left = { run: string; title: string; why: string }[];

// The hub's "Nudge all": nudgeNow for every scheduled or failed nudge whose chat isn't settled, side by side; a settled
// one's job runs now, to be dropped saying why. It answers within the hub's 60 s wait, one still being sent then says
// so. Cancelled nudges are not open, so never sent.
export async function nudgeAll(
  ctx: Ctx,
  queue: Queue,
  waitMs = 45_000,
  settled: SettledOf = (runs) => settledNow(ctx, runs),
): Promise<{ continued: number; refused: Left; settled: Left }> {
  const open = (await listing(queue)).filter((n) => n.state === 'scheduled' || n.state === 'failed');
  const why = (await settled(open.map((n) => n.run))) ?? {}; // T3 can't say: each job asks again
  const done: Left = [];
  for (const n of open) {
    const reason = why[n.run];
    if (!reason) continue;
    const job = await queue.getJob(jobId(n.run));
    if (job && (await job.isDelayed())) await job.promote();
    done.push({ run: n.run, title: n.title, why: reason });
  }
  const go = open.filter((n) => !why[n.run]);
  const whys = await Promise.all(go.map((n) => nudgeNow(ctx, queue, n.run, waitMs)));
  const refused = go.flatMap((n, i) => (whys[i] ? [{ run: n.run, title: n.title, why: whys[i] }] : []));
  return { continued: go.length - refused.length, refused, settled: done };
}

// The hub's "Don't continue": a scheduled or failed nudge's job cancelled as every job is (the Jobs page's cancel), so
// no scan adds it again; '' or why not.
export async function cancel(ctx: Ctx, queue: Queue, run: string, by = 'the owner'): Promise<string> {
  const job = await queue.getJob(jobId(run));
  const state = job ? await job.getState() : 'missing';
  const parsed = resume.schema.safeParse(job?.data);
  if (state === 'active') return 'it is being sent right now';
  if (!job || !parsed.success || (state !== 'delayed' && state !== 'waiting')) {
    return 'nothing is waiting to be nudged there';
  }
  await cancelJob(queue, jobId(run), by, (j) => viewOf(queue, j, resume.title(parsed.data)), ctx.now() * 1000);
  ctx.log.info(`resumer: ${parsed.data.thread} cancelled`);
  return '';
}

// The hub's Undo of a cancel: the nudge scheduled again for when it was due (now, if that passed); '' or why not.
export async function restore(ctx: Ctx, queue: Queue, run: string): Promise<string> {
  const c = (await cancelledOf(queue, ctx.now())).get(run);
  if (!c) return "that nudge isn't cancelled";
  const data: ResumeData = { ...c.data, by: 'schedule' };
  await forgetCancelled(queue, jobId(run));
  await add(queue, resume, data, { jobId: jobId(run), delay: Math.max(0, (data.due - ctx.now()) * 1000) });
  ctx.log.info(`resumer: ${data.thread} scheduled again`);
  return '';
}
