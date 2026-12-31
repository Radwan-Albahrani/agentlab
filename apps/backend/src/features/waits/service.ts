// Chats stopped by what clears by itself, continued once it has by saying "continue": a usage limit (T3's own resume
// needs the provider to give the reset time, and an account pool's "Quota resets in 2h 37m" reaches T3 only as the
// chat's text), a busy model (after 30 s, 90 s and 3 min) and an expired sign-in (once the agent's login is written
// again). Which chats and when: T3's `limited` read. Limits: every chat of the agent; the other two: every chat but a
// helper's and those another part of agentlab drives (repository's `driven`).
//
// A turn a lost connection cut (offline) waits as long as the internet is down (a day at most), without using up the
// busy model's tries, then goes on, a few chats at a time, named with the helpers the same cut stopped. One cut while
// the internet is up (the provider's side, a gateway) is a busy model's: the same short waits and tries.
//
// A chat whose worktree setup failed for what can pass by itself (T3's `stuckSetups` read) starts nothing until the
// setup is retried: T3's own Retry is sent after 30 s, 2 min and 10 min, one wait per failed try, then the chat is left
// and the owner told. Its run is T3's, which starts it once the setup works.
//
// A scan each minute keeps one wait per stopped T3 run (runs.db's waits), due a minute after its limit resets (an hour
// after the stop when nothing says when), and adds its delayed `resume` job, the wait's timer. The job says "continue"
// when it is due, unless the chat was started again some other way first or is settled (T3's `settled` read: archived,
// deleted, marked settled, written in or run since; then it is dropped, saying why); a refused "continue" is tried
// again each minute, then given up. The hub lists these as nudges, can send one at once, or cancel one: its job goes
// (the queue keeps the cancel, as for every job) and its run is never nudged again, but the wait stays until the reset.
import type { Job } from 'bullmq';
import { Context, Effect, Layer } from 'effect';
import { set, withLogger } from 'evlog/effect';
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
import {
  OFFLINE_LIMIT_MS,
  OFFLINE_LOOK_MS,
  RETRY_CHAIN_MS,
  RETRY_LATE_MS,
  RETRY_WAITS_MS,
  SETUP_WAITS_MS,
} from '@agentlab/core/passing';
import { T3 } from '@agentlab/t3';
import type { StuckSetup } from '@agentlab/t3/db/setups';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { network } from '@/core/utils/network.ts';
import { loginChangedAt } from '@/features/sign-ins/index.ts';
import { isRecord } from '@agentlab/platform/utils/json';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { AgentQueue } from '@/core/queue.ts';
import { NotifyService } from '@/features/notify/index.ts';
import { WaitsRepository } from './repository.ts';
import type { Wait } from './schema.ts';
import { jobId, setupKey } from './utils/ids.ts';
import { moveWait } from './utils/moves.ts';
import { LISTED, nudgedSaid, nudgeOf, timesOf } from './utils/nudge.ts';
import { AGED_MS, dueMsOf, SIGNIN_LIMIT_MS } from './utils/delay.ts';
import { isOpen } from './machine.ts';
import { MAX_TRIES, resume } from './utils/resume.ts';
import { settledIn, stoppedIn, type Stopped } from './utils/stopped.ts';
import { wordsFor, type Cut } from './utils/words.ts';

export const DROPPED = 'started again before it was due';
// {run: {data, at}}: the nudges the owner cancelled, as the Accounts app kept them before (carryOverCancelled)
export const CANCELLED = `${PREFIX}:resumer:cancelled`;
export const KEEP_MS = 3 * 86_400_000; // a nudge that is over is shown this long
const CONTINUE_IT = 'Write "continue" in it to try again.';
export const SETUP_IT = 'Open it and press Retry, or choose another workspace.';

export type ResumeData = z.output<typeof resume.schema>;
export type Outcome = { outcome: 'sent' } | { outcome: 'dropped'; note: string };
export interface Cancelled {
  data: ResumeData;
  atMs: number;
}
type Left = { run: string; title: string; why: string }[];
// what a wait is made of: a stopped chat, or a failed setup
type Waiting = Omit<Stopped, 'why'> & { why?: Wait['why'] };
interface Kept {
  attempts?: number;
  by?: ResumeData['by'];
}

// A Python-era or pre-waits resume job's data: the wait's times were in it (epoch seconds; read once, into ms).
const secondsToMs = (seconds: number): number => Math.round(seconds * SECOND_MS);
const OldResume = z.object({
  run: z.string(),
  thread: z.string(),
  stopped: z.number(),
  resetsAt: z.number().nullable().catch(null),
  due: z.number(),
});
const OldCancelled = z.object({ data: resume.schema, at: z.number() });

export class WaitsService extends Context.Service<
  WaitsService,
  {
    readonly stoppedNow: Effect.Effect<Stopped[] | undefined>; // undefined: T3 could not say
    readonly settledNow: (runs: readonly string[]) => Effect.Effect<Record<string, string> | undefined>;
    // `cut`: when the outage began and the helpers it stopped, for a chat a lost connection stopped
    readonly sayContinue: (
      thread: string,
      why?: Stopped['why'],
      cut?: Cut,
    ) => Effect.Effect<{ ok: boolean; detail: string }>;
    // tells the owner a chat is left stopped, why and what to do (`next`: else write "continue")
    readonly tell: (thread: string, title: string, why: string, next?: string) => Effect.Effect<void>;
    readonly setupsNow: Effect.Effect<StuckSetup[] | undefined>; // undefined: T3 could not say
    readonly retrySetup: (thread: string, run: string) => Effect.Effect<{ ok: boolean; detail: string }>;
    // whether the agent has been signed in again since the chat stopped
    readonly signedInSince: (stoppedMs: number) => Effect.Effect<boolean>;
    // no "continue" for the chat's failed run (its companion has retrying off)
    readonly noRetry: (thread: string, nowMs: number) => Effect.Effect<void>;
    // a stopped chat's wait and its job (attempts: the tries it has left; by: who asked for it)
    readonly keep: (s: Stopped, dueMs: number, nowMs: number, opts?: Kept) => Effect.Effect<void>;
    readonly scan: (nowMs: number) => Effect.Effect<void>;
    readonly listing: (nowMs: number) => Effect.Effect<Nudge[]>;
    // when the agent's usage limit lifts while a wait holds it (ms), else undefined; a cancelled nudge's wait holds too
    readonly pausedUntil: (nowMs: number) => Effect.Effect<number | undefined>;
    readonly nudgeNow: (run: string, nowMs: number, waitMs?: number) => Effect.Effect<string>;
    readonly nudgeAll: (
      nowMs: number,
      waitMs?: number,
    ) => Effect.Effect<{ continued: number; refused: Left; settled: Left }>;
    readonly cancel: (run: string, by: string, nowMs: number) => Effect.Effect<string>;
    readonly restore: (run: string, nowMs: number) => Effect.Effect<string>;
    readonly cancelledOf: (nowMs: number) => Effect.Effect<Map<string, Cancelled>>;
    readonly cancelledIn: (thread: string, nowMs: number) => Effect.Effect<string[]>;
    // the record the Accounts app kept before the queue had its own (CANCELLED), carried over into it once
    readonly carryOverCancelled: Effect.Effect<number>;
    // the waits of resume jobs made before runs.db kept them, from their data; how many
    readonly adoptJobs: (nowMs: number) => Effect.Effect<number>;
  }
>()('agentlab/waits/WaitsService', {
  make: Effect.gen(function* make() {
    const repo = yield* WaitsRepository;
    const queue = yield* AgentQueue;
    const t3 = yield* T3;
    const ctx = yield* AgentCtx;
    const notes = yield* NotifyService;
    const signedInSince = (stoppedMs: number) => Effect.sync(() => loginChangedAt(ctx) > stoppedMs);
    const parsed = (data: unknown) => resume.schema.safeParse(data);

    const cancelledOf = (nowMs: number) =>
      Effect.promise(async () => {
        const out = new Map<string, Cancelled>();
        for (const c of (await cancelledJobs(queue, nowMs)).values()) {
          const data = c.view.name === resume.name ? parsed(c.data) : undefined;
          if (data?.success) out.set(data.data.run, { data: data.data, atMs: c.at });
        }
        return out;
      });
    const stoppedNow = t3.limited.pipe(
      Effect.map(stoppedIn),
      Effect.orElseSucceed(() => undefined),
    );
    const setupsNow = t3.stuckSetups.pipe(Effect.orElseSucceed(() => undefined));
    const settledNow = (runs: readonly string[]) =>
      runs.length
        ? t3.settledRuns(runs).pipe(
            Effect.map(settledIn),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.succeed<Record<string, string> | undefined>({});
    const keep = (s: Waiting, dueMs: number, nowMs: number, { attempts, by = 'schedule' }: Kept = {}) =>
      Effect.gen(function* keep() {
        yield* repo.add({
          t3RunId: s.run,
          threadId: s.thread,
          stoppedMs: s.stopped,
          resetsMs: s.resets_at,
          dueMs,
          updatedMs: nowMs,
          why: s.why ?? 'limit',
        });
        const wait = yield* repo.get(s.run);
        if (!wait || !isOpen(wait.state)) return; // resumed or cancelled already
        const data = { run: s.run, thread: s.thread, title: s.title, by, why: wait.why };
        const delay = Math.max(0, wait.dueMs - nowMs);
        yield* Effect.promise(() =>
          add(queue, resume, data, { jobId: jobId(s.run), delay, ...(attempts ? { attempts } : {}) }),
        );
      });
    // told once, when a passing failure's chat is left stopped; a companion tells of its own
    const tell = (thread: string, title: string, why: string, next: string = CONTINUE_IT) =>
      Effect.gen(function* tell() {
        if (yield* repo.ofCompanion(thread)) return;
        const chat = title ? `“${title.slice(0, 80)}”` : 'a chat';
        const text = `Gave up on ${chat}: ${why}. ${next}`;
        yield* notes.send({ thread, title: '', text, urgent: false, quiet: false, link: '' }).pipe(Effect.ignore);
      });
    // a wait kept as cancelled: that run is never carried on
    const leave = (run: string, thread: string, stoppedMs: number, why: Wait['why'], nowMs: number) =>
      repo.add({
        t3RunId: run,
        threadId: thread,
        stoppedMs,
        dueMs: stoppedMs,
        updatedMs: nowMs,
        why,
        state: 'cancelled',
      });
    // a passing failure's wait: the busy model's next backoff, or given up on after the last (kept, never continued);
    // a sign-in's until it gives up; a lost connection's until the internet is back
    const keepPassing = (s: Stopped, nowMs: number) =>
      Effect.gen(function* keepPassing() {
        if (s.why === 'signin') return yield* keep(s, s.stopped + SIGNIN_LIMIT_MS, nowMs);
        if (yield* repo.get(s.run)) return yield* keep(s, s.stopped, nowMs); // already judged: its job, if it has one
        const cut = s.why === 'offline';
        // noticed late after an outage is no old news: someone's chat still waits
        if (nowMs - s.stopped > (cut ? OFFLINE_LIMIT_MS : RETRY_LATE_MS)) return;
        if (cut && !(yield* Effect.promise(() => network.online())))
          return yield* keep(s, s.stopped + OFFLINE_LOOK_MS, nowMs);
        const tried = yield* repo.retried(s.thread, s.stopped - RETRY_CHAIN_MS);
        const wait = RETRY_WAITS_MS[tried];
        if (wait !== undefined) return yield* keep({ ...s, why: 'retry' }, s.stopped + wait, nowMs);
        yield* leave(s.run, s.thread, s.stopped, 'retry', nowMs);
        yield* tell(s.thread, s.title, 'the model stayed busy');
      });
    // a failed setup's next retry, or given up on after the last; one first noticed late is left alone
    const keepSetup = (s: StuckSetup, nowMs: number) =>
      Effect.gen(function* keepSetup() {
        const stuck = { thread: s.thread, title: s.title, stopped: s.failed, resets_at: null, why: 'setup' as const };
        const key = setupKey(s);
        const known = yield* repo.get(key);
        if (known) return yield* keep({ ...stuck, run: key }, known.dueMs, nowMs);
        if (nowMs - s.failed > RETRY_LATE_MS) return;
        const tried = yield* repo.retried(s.thread, s.requested - 1, 'setup');
        const wait = SETUP_WAITS_MS[tried];
        if (wait !== undefined) return yield* keep({ ...stuck, run: key }, s.failed + wait, nowMs);
        const over = `${s.run}:setup:over`; // kept, so a later Retry by hand that fails is not told again
        if (yield* repo.get(over)) return;
        yield* leave(over, s.thread, s.failed, 'setup', nowMs);
        yield* tell(s.thread, s.title, 'its worktree setup kept failing', SETUP_IT);
      });
    const listing = (nowMs: number) =>
      Effect.gen(function* listing() {
        const read: [Job, (typeof LISTED)[number]][] = [];
        for (const bull of LISTED)
          for (const job of yield* Effect.promise(() => queue.getJobs([bull])))
            if (job.name === resume.name) read.push([job, bull]);
        const cancelled = yield* cancelledOf(nowMs);
        const runs = [...read.map(([job]) => String((job.data as { run?: unknown }).run)), ...cancelled.keys()];
        const kept = yield* repo.some(runs);
        const byId = new Map<string, Nudge>();
        // the hub's nudges are the usage limit's: the other jobs are on its Jobs page
        for (const [job, bull] of read) {
          const data = parsed(job.data);
          const wait = data.success ? kept.get(data.data.run) : undefined;
          // a job that moved on while we looked is shown as it is now
          if (data.success && data.data.why === 'limit' && wait)
            byId.set(job.id ?? data.data.run, nudgeOf(job, bull, data.data, wait));
        }
        for (const [run, { data: d, atMs }] of cancelled) {
          const wait = kept.get(run);
          if (d.why !== 'limit' || byId.has(jobId(run)) || !wait) continue; // scheduled again
          const at = atMs / 1000;
          const { why: _why, ...said } = d;
          byId.set(jobId(run), { ...said, ...timesOf(wait), state: 'cancelled', at, tries: 0, note: '' });
        }
        const over = new Set(['sent', 'dropped', 'gave_up', 'cancelled']);
        return [...byId.values()]
          .filter((n) => !over.has(n.state) || nowMs - n.at * 1000 < KEEP_MS)
          .sort((a, b) => b.stopped - a.stopped);
      });
    const nudgeNow = (run: string, nowMs: number, waitMs = 100_000) =>
      Effect.gen(function* nudgeNow() {
        const job = yield* Effect.promise(() => queue.getJob(jobId(run)));
        const state = job ? yield* Effect.promise(() => job.getState()) : 'missing';
        const data = parsed(job?.data);
        if (!job || !data.success || (state !== 'delayed' && state !== 'failed'))
          return 'nothing is waiting to be nudged there';
        yield* repo.dueAt(run, nowMs, nowMs);
        yield* Effect.promise(async () => {
          await job.updateData({ ...data.data, by: 'hub' });
          if (state === 'failed') await job.retry('failed');
          else await job.promote();
        });
        yield* set({ wait: { run, by: 'hub' } });
        const end = Date.now() + waitMs;
        while (Date.now() < end) {
          yield* Effect.sleep('200 millis');
          const now = yield* Effect.promise(() => queue.getJob(job.id ?? ''));
          const s = now ? yield* Effect.promise(() => now.getState()) : 'missing';
          if (now && s === 'completed') return nudgedSaid(now.returnvalue);
          if (now && (s === 'failed' || (s === 'delayed' && now.attemptsMade > 0)))
            return now.failedReason || "T3 didn't take it";
        }
        return 'it is being sent: look again in a moment';
      }).pipe(withLogger('waits.nudge_now'));

    return {
      stoppedNow,
      settledNow,
      sayContinue: (thread, why, cut) =>
        // what a stopped chat is told: a bare "continue" let a lead read its helpers' limit errors as failures
        t3.nudge(thread, wordsFor(why ?? 'limit', ctx.now(), cut)).pipe(
          Effect.as({ ok: true, detail: '' }),
          Effect.catch((e) => Effect.succeed({ ok: false, detail: e.why })),
        ),
      signedInSince,
      tell,
      setupsNow,
      retrySetup: (thread, run) =>
        t3.retrySetup(thread, run).pipe(
          Effect.as({ ok: true, detail: '' }),
          Effect.catch((e) => Effect.succeed({ ok: false, detail: e.why })),
        ),
      noRetry: (thread, nowMs) =>
        Effect.gen(function* noRetry() {
          const failed = ((yield* stoppedNow) ?? [])
            .filter((s) => s.thread === thread && (s.why === 'retry' || s.why === 'offline'))
            .map((s) => ({ run: s.run, atMs: s.stopped, why: 'retry' as const }));
          const unset = ((yield* setupsNow) ?? [])
            .filter((s) => s.thread === thread)
            .map((s) => ({ run: setupKey(s), atMs: s.failed, why: 'setup' as const }));
          for (const s of [...failed, ...unset]) {
            yield* leave(s.run, thread, s.atMs, s.why, nowMs);
            const wait = yield* repo.get(s.run);
            if (wait && isOpen(wait.state)) yield* moveWait(repo, s.run, { type: 'dropped' }, nowMs);
            yield* Effect.promise(async () => {
              await (await queue.getJob(jobId(s.run)))?.remove().catch(() => undefined);
            });
          }
        }),
      keep,
      // a new stopped run gets its wait and job unless the owner cancelled its nudge; a waiting job whose chat is no
      // longer stopped, or is settled, runs now, and drops; a sign-in's runs once signed in again; a wait nothing
      // will run any more is over
      scan: (nowMs) =>
        Effect.gen(function* scan() {
          const [stopped, setups] = yield* Effect.all([stoppedNow, setupsNow]);
          if (!stopped || !setups) return; // T3 could not say: change nothing
          const cancelled = yield* cancelledOf(nowMs);
          const passing = stopped.filter((s) => s.why && s.why !== 'limit');
          const threads = [...passing, ...setups].map((s) => s.thread);
          const driven = yield* repo.driven(threads);
          const restarting = yield* repo.driven(threads, true);
          for (const s of stopped) {
            if (cancelled.has(s.run)) continue;
            if (!s.why || s.why === 'limit') yield* keep(s, dueMsOf(s), nowMs);
            else if (!(s.why === 'offline' ? restarting : driven).has(s.thread)) yield* keepPassing(s, nowMs);
          }
          for (const s of setups) {
            if (!cancelled.has(setupKey(s)) && !restarting.has(s.thread)) yield* keepSetup(s, nowMs);
          }
          const kept = new Map((yield* repo.open()).map((w) => [w.t3RunId, w]));
          const said = new Set([...stopped.map((s) => s.run), ...setups.map(setupKey)]);
          // T3's read leaves an old stop out: a wait kept for one goes on until its chat is settled
          const live = new Set(said);
          for (const w of kept.values()) if (w.why !== 'setup' && nowMs - w.stoppedMs >= AGED_MS) live.add(w.t3RunId);
          const waiting: [Job, string][] = [];
          for (const job of yield* Effect.promise(() => queue.getJobs(['delayed']))) {
            const data = job.name === resume.name ? parsed(job.data) : undefined;
            if (!data?.success) continue;
            const wait = kept.get(data.data.run);
            if (wait?.why === 'signin' && (yield* signedInSince(wait.stoppedMs))) {
              yield* repo.dueAt(data.data.run, nowMs, nowMs);
              yield* Effect.promise(() => job.promote());
            } else if (!live.has(data.data.run)) yield* Effect.promise(() => job.promote());
            // a failed setup's wait is no run of T3's: its read alone says whether it still stands
            else if (data.data.why !== 'setup') waiting.push([job, data.data.run]);
          }
          const why = waiting.length ? yield* settledNow(waiting.map(([, run]) => run)) : {};
          for (const [job, run] of waiting) if (why?.[run]) yield* Effect.promise(() => job.promote());
          let closed = 0;
          for (const w of kept.values()) {
            const run = w.t3RunId;
            let over: boolean;
            let refused: string | undefined; // the title of a chat whose "continue" T3 would not take
            if (cancelled.has(run)) over = !live.has(run) || w.dueMs <= nowMs;
            else {
              const job = yield* Effect.promise(() => queue.getJob(jobId(run)));
              const state = job ? yield* Effect.promise(() => job.getState()) : 'missing';
              if (state === 'failed' && w.why !== 'limit') refused = parsed(job?.data).data?.title ?? '';
              over =
                refused !== undefined ||
                (!said.has(run) && ['missing', 'unknown', 'completed', 'failed'].includes(state));
            }
            if (!over) continue;
            yield* moveWait(repo, run, { type: 'dropped' }, nowMs);
            if (refused !== undefined) {
              if (w.why === 'setup') yield* tell(w.threadId, refused, "T3 wouldn't retry its setup", SETUP_IT);
              else yield* tell(w.threadId, refused, "T3 wouldn't take the message");
            }
            closed += 1;
          }
          yield* set({ waits: { stopped: stopped.length, settled: Object.keys(why ?? {}).length, closed } });
        }).pipe(withLogger('waits.scan')),
      listing,
      pausedUntil: (nowMs) => repo.nextDue(nowMs),
      nudgeNow,
      // nudgeNow for every scheduled or failed nudge whose chat isn't settled, side by side; a settled one's job runs
      // now, to be dropped saying why. Cancelled nudges are not open, so never sent.
      nudgeAll: (nowMs, waitMs = 45_000) =>
        Effect.gen(function* nudgeAll() {
          const open = (yield* listing(nowMs)).filter((n) => n.state === 'scheduled' || n.state === 'failed');
          const why = (yield* settledNow(open.map((n) => n.run))) ?? {}; // T3 can't say: each job asks again
          const done: Left = [];
          for (const n of open) {
            const reason = why[n.run];
            if (!reason) continue;
            const job = yield* Effect.promise(() => queue.getJob(jobId(n.run)));
            if (job && (yield* Effect.promise(() => job.isDelayed()))) yield* Effect.promise(() => job.promote());
            done.push({ run: n.run, title: n.title, why: reason });
          }
          const go = open.filter((n) => !why[n.run]);
          const whys = yield* Effect.all(
            go.map((n) => nudgeNow(n.run, nowMs, waitMs)),
            { concurrency: 'unbounded' },
          );
          const refused = go.flatMap((n, i) => (whys[i] ? [{ run: n.run, title: n.title, why: whys[i] }] : []));
          return { continued: go.length - refused.length, refused, settled: done };
        }),
      // a scheduled or failed nudge's job cancelled as every job is (the Jobs page's cancel), so no scan adds it again
      cancel: (run, by, nowMs) =>
        Effect.gen(function* cancel() {
          const job = yield* Effect.promise(() => queue.getJob(jobId(run)));
          const state = job ? yield* Effect.promise(() => job.getState()) : 'missing';
          const data = parsed(job?.data);
          if (state === 'active') return 'it is being sent right now';
          if (!job || !data.success || (state !== 'delayed' && state !== 'waiting'))
            return 'nothing is waiting to be nudged there';
          const title = resume.title(data.data);
          yield* Effect.promise(() => cancelJob(queue, jobId(run), by, (j) => viewOf(queue, j, title), nowMs));
          yield* set({ wait: { run, cancelledBy: by } });
          return '';
        }).pipe(withLogger('waits.cancel')),
      // the hub's Undo of a cancel: the nudge scheduled again for when it was due (now, if that passed)
      restore: (run, nowMs) =>
        Effect.gen(function* restore() {
          const c = (yield* cancelledOf(nowMs)).get(run);
          const wait = yield* repo.get(run);
          if (!c || !wait) return "that nudge isn't cancelled";
          const data: ResumeData = { ...c.data, by: 'schedule' };
          yield* Effect.promise(async () => {
            await forgetCancelled(queue, jobId(run));
            await add(queue, resume, data, { jobId: jobId(run), delay: Math.max(0, wait.dueMs - nowMs) });
          });
          yield* set({ wait: { run, restored: true } });
          return '';
        }).pipe(withLogger('waits.restore')),
      cancelledOf,
      cancelledIn: (thread, nowMs) =>
        Effect.map(cancelledOf(nowMs), (all) =>
          [...all.values()].filter((c) => c.data.thread === thread).map((c) => c.data.run),
        ),
      carryOverCancelled: Effect.promise(async () => {
        const client = await queue.getBackend().client;
        let moved = 0;
        for (const [run, text] of Object.entries(await client.hgetall(CANCELLED))) {
          let raw: unknown;
          try {
            raw = JSON.parse(text);
          } catch {
            continue;
          }
          const read = OldCancelled.safeParse(raw);
          if (!read.success || !isRecord(raw)) continue;
          const { data, at } = read.data;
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
            createdAt: secondsToMs(at),
            finishedAt: secondsToMs(at),
          };
          // the whole data as it was kept: adoptJobs reads the wait's times in it
          await recordCancelled(queue, jobId(run), { by: 'the owner', at: secondsToMs(at), view, data: raw['data'] });
          moved += 1;
        }
        await client.del(CANCELLED);
        return moved;
      }),
      adoptJobs: (nowMs) =>
        Effect.gen(function* adoptJobs() {
          const datas: unknown[] = [];
          // not the finished ones: a wait made for those would never end
          for (const job of yield* Effect.promise(() => queue.getJobs(['delayed', 'waiting', 'active', 'failed'])))
            if (job.name === resume.name) datas.push(job.data);
          for (const c of (yield* Effect.promise(() => cancelledJobs(queue, nowMs))).values())
            if (c.view.name === resume.name) datas.push(c.data);
          let adopted = 0;
          for (const data of datas) {
            const old = OldResume.safeParse(data);
            if (!old.success || (yield* repo.get(old.data.run))) continue;
            const d = old.data;
            yield* repo.add({
              t3RunId: d.run,
              threadId: d.thread,
              stoppedMs: secondsToMs(d.stopped),
              resetsMs: d.resetsAt === null ? null : secondsToMs(d.resetsAt),
              dueMs: secondsToMs(d.due),
              updatedMs: nowMs,
            });
            adopted += 1;
          }
          return adopted;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(WaitsRepository.layer),
    Layer.provide(NotifyService.layer),
  );
}
