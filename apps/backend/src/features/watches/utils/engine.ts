// The watch's steps, each run by a job on the agent's `watch` queue (jobs.ts): start, the exploration chat (the PR's
// claims, how production shows each, what else could break) and its validation, the release poll, the scheduled
// checks, a wake's triage, the fix and the owner's merge, the window's end with the claims' verdict and a look into
// those not confirmed, and each connector's sign-in. Every change of state is an event to a machine (store.ts).
//
// A check is one turn of the watch's check chat (owner decision 15): T3's quick model, held to approval-required mode,
// reads the connectors the owner allowed for the repository and answers a schema (spec.ts CheckOut). Every tool it
// asks for is answered here (gate): only a read tool the owner's Allow named, of an allowed connector, runs; another
// connector tool is declined and the turn goes on without it, any other request (a shell command, a file write) is
// declined and the turn stopped. Triage, the looks into
// claims and the fix run in the watch's own chat on the standard tier's model, set on each of those turns.
import { basename, join } from 'node:path';
import { OFFLINE_GIVE_UP_MS, OFFLINE_LIMIT_MS, OFFLINE_LOOK_MS } from '@agentlab/core/passing';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';
import { networkError } from '@/core/utils/network.ts';
import { getDomain } from 'tldts';
import type {
  ActInput,
  Called,
  Evidence,
  NextStep,
  NoticeButton,
  NoticeKind,
  NoticeTone,
  Step,
  Verdict,
} from '@agentlab/core/watch';
import { longWaitNote, waitedLong, waitingWords, type Waiting } from '@agentlab/core/bridge';
import { answerable } from '@agentlab/core/watch-rules';
import { commandCheck, UNWRITTEN, vetted } from './commands.ts';
import { commandsOf, leftStepsOf, openStepsOf, withAsked, withManual } from './owner-steps.ts';
import { repoFolder } from '@agentlab/core/docket-repo';
import { readJsonLoose } from '@agentlab/platform/files';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { buttonOf } from '@agentlab/platform/auth/approval';
import { prRef, prUrl as prLink } from '@agentlab/core/pull-rules';
import type { Ctx } from '@/core/agent-ctx.ts';
import type { Chats } from '../../chats/index.ts';
import { pulls, records, viewed } from '@/features/github/index.ts';
import type { Workspace } from '../../workspace/index.ts';
import { going, pause } from '@/core/stopping.ts';
import { approvalRefused, CHANGED, signedApproval } from './approval.ts';
import { checkEveryMs, LATE_EVERY_MS } from './cadence.ts';
import type { Pending, WatchChats } from './chats.ts';
import { groupChat, restWatchChat, settleCheckChat, settleOverWatch, startWatchChat } from './check-chats.ts';
import { claimChecked, claimWaiting, freshClaim, restoreClaim } from '@/features/watches/claim.machine.ts';
import { brokeBy, verdictOf } from './claims.ts';
import type { FixRuns, RunLook } from './fix-runs.ts';
import {
  connectors,
  isReadTool,
  McpError,
  readTools,
  signinUsable,
  specOf,
  trustOf,
  type Mcp,
  type SigninKeeper,
  type SigninState,
  type Tool,
} from '@/features/connectors/index.ts';
import { onlyProduction, skippedWords } from './production.ts';
import { briefs } from '@/features/briefs/index.ts';
import * as prompts from './prompts.ts';
import { prDiff, prInfo, releaseSeen, SignalRefused, type Gh, type PrInfo } from './release.ts';
import type { Adopted } from '../fix.machine.ts';
import {
  Acted,
  AdoptReview,
  checkSchema,
  type CheckOut,
  FixDecision,
  Handover,
  Investigation,
  MAX_ISSUES,
  partsOf,
  planSeen,
  refOf,
  Triage,
  type Ask,
  type ReadTools,
  type RepoConfig,
} from './spec.ts';
import * as sheet from './batch.ts';
import { askMessage, stepMessage, writeRecord } from './steps.ts';
import * as store from './store.ts';
import { freshWatch, watchOver, type WatchState } from '@/features/watches/watch.machine.ts';
import { errorText, saysUnreachable } from '@agentlab/platform/utils/text';
import { z } from 'zod';

export const WATCH = 'watch';
export const AGE_MS = 7 * DAY_MS; // never released in a week: expired
// a chat past its cap is stopped
export const CAPS = {
  exploreMs: 15 * MINUTE_MS,
  checkMs: 5 * MINUTE_MS,
  wakeMs: 10 * MINUTE_MS,
  decisionMs: 30 * MINUTE_MS, // acting on the owner's answer
  reviewMs: HOUR_MS,
  oldFixMs: 45 * MINUTE_MS, // a fix sent to its watch's chat before runs made them
};
export const UNDO_MS = 6000; // the owner's Merge waits this long for an Undo
export const CHECKS_PER_CHAT = 12; // a check chat this full (or a day old, or compacted) is settled for a fresh one
export const CHECK_CHAT_MS = DAY_MS;
// a check turn also covers the running watches due within this long (their own cadence goes on from there)
export const CHECK_RIDE_MS = 5 * MINUTE_MS;
const UNSURE_EXTEND_MS = 2 * HOUR_MS; // a window that ends with a claim still unsure grows by this at least
const MAX_LOOKS = 3; // claims a finished watch looks into
export const MISSED_MAX = 3; // checks in a row that didn't come back hold the watch on the owner
const NUDGES = 3; // how often a fix's stuck chat is told to go on
export const REVIEW_POLL_MS = 60_000; // a fix's run is looked at this often, each look a job of its own
const CHECKING = new Set<WatchState>(['watching', 'hit', 'fixing']);
// a fix goes on while the watch triages a newer issue, or its checks pause for a rollback
const GOES_ON = new Set<WatchState>(['fixing', 'hit', 'watching', 'paused_rollback']);
const ENDED = new Set(['cancelled', 'failed', 'interrupted', 'rolled_back']); // a run over without completing

export type JobName =
  | 'watch-explore'
  | 'watch-validate'
  | 'watch-release'
  | 'watch-check'
  | 'watch-wake'
  | 'watch-fix'
  | 'watch-review'
  | 'watch-merge'
  | 'watch-end'
  | 'watch-investigate'
  | 'watch-decision'
  | 'watch-signin-follow';

// The queue as the steps use it (jobs.ts puts BullMQ behind it; job ids make a step sent twice one job).
export interface WatchJobs {
  // fresh: a finished or failed job of that id is cleared first, so the step runs again (one still running stays one)
  add(
    name: JobName,
    data: Record<string, unknown>,
    opts?: { id?: string; delayMs?: number; fresh?: boolean },
  ): Promise<void>;
  cancel(id: string): Promise<void>; // a waiting (delayed) job taken back
  every(key: string, everyMs: number, name: JobName, data: Record<string, unknown>): Promise<void>;
  unschedule(key: string): Promise<void>;
  next(key: string): Promise<number | null>; // epoch ms of its next run
}

export interface WatchDeps extends store.Store {
  chats: Chats;
  t3: WatchChats;
  mcp: Mcp;
  signin: SigninKeeper; // the connectors' sign-ins: it renews them, the watches read its state and are told its changes
  gh: Gh;
  jobs: WatchJobs;
  workspace: Workspace;
  runs: FixRuns; // the runs that make the fixes
  pausedUntil: () => Promise<number | undefined>; // epoch ms a usage limit holds the model until
  online: () => Promise<boolean>; // whether this machine's internet is up
  pollMs: number;
  stopped: AbortSignal; // the service stops: a step waiting on its chat lets go (ReleasedError) and reads nothing more
}

export type Checkpoint = (patch: Record<string, unknown>) => Promise<void>;

// A step that must wait (a usage limit): the job goes back to the queue until then.
export class Later extends Error {
  readonly untilMs: number;
  constructor(untilMs: number) {
    super('waiting out the usage limit');
    this.untilMs = untilMs;
  }
}

const safeId = (s: string) => s.replace(/[^\w.-]/g, '-');

// The chat a reply about the watch goes on in ('' when none has decided anything yet), and its record as it is now, for
// the chat that takes the reply.
export function chatOf(d: store.Store, w: store.WatchRow): { thread: string; record: string } {
  return { thread: w.thread, record: writeRecord(d, folder(d, w.id), w) };
}

// The chat that set the watch up; a watch from before it had one of its own did it in the watch's chat.
const setupOf = (w: store.WatchRow): string => w.setup || w.thread;

export function folder(d: store.Store, id: string): string {
  return join(d.ctx.paths.handoff, `watch-${safeId(id)}`);
}

function why(error: unknown): string {
  return errorText(error).slice(0, 500);
}

// A watch's card on the hub, which its chat notices point at for what they never carry; '' when the hub's address is unknown.
export function hubOf(ctx: Ctx, watchId: string): string {
  const { hubUrl, agentId } = ctx.env;
  return hubUrl ? `${hubUrl}/agents/${agentId}?watch=${encodeURIComponent(watchId)}#watches` : '';
}

// A Docket issue on the hub; '' for none, or when the hub's address is unknown.
const issueLink = ({ env }: Ctx, issue: string): string =>
  issue && env.hubUrl ? `${env.hubUrl}/docket/${issue.toUpperCase()}` : '';

function must(d: store.Store, id: string): store.WatchRow {
  const row = store.watchRow(d, id);
  if (!row) throw new Error(`no watch ${id}`);
  return row;
}

const stagesOf = (pr: PrInfo) => ({
  openedAt: pr.openedAt,
  mergedAt: pr.mergedAt,
  review: pr.review,
  checks: pr.checks,
});

// --- starting --------------------------------------------------------------------------------------------------------

export interface StartIn {
  pr: string;
  hours?: number | undefined;
  called?: Called | undefined;
  by: string;
  once?: boolean | undefined; // an automatic start: none when the pull request was ever watched
}

export function start(d: WatchDeps, input: StartIn) {
  return startOne(d, input, '');
}

export interface StartManyIn {
  prs: string[];
  hours?: number | undefined;
  called?: Called | undefined;
  by: string;
}

// Several PRs started together (decision 22): each is its own watch, explored on its own, and they share one plan sheet
// and one Allow. A PR that can't start (closed or unreadable) is listed and left out; the
// rest go on. Its first watch tells the batch in chat, once.
export async function startMany(d: WatchDeps, input: StartManyIn) {
  const batch = safeId(`batch-${d.ctx.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`);
  const started: Awaited<ReturnType<typeof startOne>>[] = [];
  const left: { pr: string; why: string }[] = [];
  const seen = new Set<string>();
  for (const pr of input.prs) {
    const ref = prRef(pr);
    const key = ref ? `${ref.repo}#${ref.number}` : pr;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      started.push(await startOne(d, { ...input, pr }, batch, true));
    } catch (error) {
      left.push({ pr: ref ? key : pr, why: error instanceof Error ? error.message : why(error) });
    }
  }
  const fresh = started.filter((s) => !s.again);
  const lead = fresh[0];
  if (!lead) throw refuse(409, left.map((l) => `${l.pr}: ${l.why}`).join(' ') || 'Those are being watched already.');
  store.saveBatch(d, batch, '');
  const words =
    fresh.length > 1
      ? prompts.say.startedBatch(
          fresh.map((s) => s.number),
          lead.hours,
        )
      : prompts.say.started(must(d, lead.id), lead.hours);
  // the owner reads one line for them all; each PR's author hears of their own
  for (const s of fresh)
    store.notify(d, s.id, 'started', s === lead ? words : '', [], {
      author: prompts.say.startedAuthor(must(d, s.id), s.hours),
    });
  return { batch, started, left };
}

async function startOne(d: WatchDeps, input: StartIn, batch: string, inBatch = false) {
  const ref = prRef(input.pr);
  if (!ref) throw refuse(400, 'Give a pull request link, or owner/repo#123.');
  const had = () => d.repo.watchesOfPr(ref.repo, ref.number).find((w) => input.once === true || !watchOver(w.state));
  const asThere = (w: store.WatchRow) => ({ id: w.id, ...ref, hours: w.context.hours, again: true });
  const going = had();
  if (going) return asThere(going);
  const pr = await prInfo(d.gh, ref.repo, ref.number).catch((error: unknown) => {
    throw refuse(502, why(error));
  });
  // started meanwhile; from here to the row's insert nothing waits
  const meanwhile = had();
  if (meanwhile) return asThere(meanwhile);
  if (pr.state === 'CLOSED') throw refuse(409, `${ref.repo}#${ref.number} was closed without merging.`);
  const config = store.repoConfig(d, ref.repo);
  const hours = input.hours ?? config?.hours ?? 4;
  const id = safeId(`${ref.repo.replace('/', '-')}-${ref.number}-${d.ctx.now().toString(36)}`);
  const fresh = freshWatch(hours);
  const now = d.ctx.now();
  d.repo.addWatch({
    id,
    repo: ref.repo,
    number: ref.number,
    title: pr.title,
    author: pr.author,
    url: pr.url,
    pr: stagesOf(pr),
    called: input.called ?? null,
    by: input.by || 'the owner',
    batch,
    state: 'mapping',
    context: fresh.context,
    config: config ?? null,
    created: now,
    updated: now,
  });
  store.log(d, id, input.by || 'the owner', `started a ${hours} h watch`);
  if (pr.state === 'MERGED') store.move(d, id, { type: 'merged', sha: pr.mergeSha });
  if (!inBatch) {
    const w = must(d, id);
    store.notify(d, id, 'started', prompts.say.started(w, hours), [], { author: prompts.say.startedAuthor(w, hours) });
  }
  await d.jobs.add('watch-explore', { watchId: id }, { id: `explore-${id}-0` });
  await schedule(d, id);
  return { id, ...ref, hours, again: false };
}

// --- the exploration -------------------------------------------------------------------------------------------------

export function connectorList(ctx: Ctx): { name: string; what: string }[] {
  const all = connectors.servers(ctx);
  return Object.keys(connectors.load(ctx))
    .filter((name) => specOf(ctx, name) !== undefined)
    .map((name) => ({ name, what: all[name]?.what ?? '' }));
}

async function projectOf(d: WatchDeps, repo: string): Promise<string> {
  const folder = repoFolder(repo, await d.workspace.repos());
  return folder ? join(d.ctx.env.workspace, folder) : d.ctx.env.workspace;
}

const STOPPED = Symbol('the owner stopped the watch');

// A chat's file that never came: why, for the failure's detail.
class Missing {
  readonly why: string;
  constructor(why: string) {
    this.why = why;
  }
}
const whyOf = (got: unknown, otherwise: string): string => (got instanceof Missing ? got.why : otherwise);

export const REMIND_START_MS = 2 * MINUTE_MS; // a reminder's turn has this long to start before it counts as unanswered
export const WAKE_START_MS = 2 * MINUTE_MS; // the turn that a helper's end wakes the chat for has this long to start
export const RETRY_AFTER_MS = 2 * MINUTE_MS; // a turn a provider error or an interruption cut is tried again after this
export const LIMIT_AFTER_MS = 2 * MINUTE_MS; // a usage limit's wait ends this long after the reset: the waits feature's "continue" is in by then
const LIMIT_UNKNOWN_MS = HOUR_MS; // a limit that says nothing of its reset is taken to reset this long after the stop (as the waits do)
const LIMIT_GIVE_UP_MS = 30 * MINUTE_MS; // a chat still stopped this long after its reset is not coming back: the step treats it as ended

// The data every chat step carries between its tries.
interface StepData {
  sent?: boolean;
  reminded?: boolean;
  retried?: boolean;
  sinceMs?: number | undefined;
  backMs?: number | undefined; // when the internet was first seen back after it cut the chat's turn
  told?: boolean; // the owner was told the plain failure while its triage waits
}

// How the chat's newest turn ended, when it ended after `since`: undefined while none did. retry: a provider error or
// an interruption (not the agent's own choice), which a second try may get past. limit: a usage limit stopped it, and
// when it resets (epoch ms), whenever it stopped: the chat is continued after the reset, so the step waits, unless the
// reset was long ago and nothing continued it. cut: a lost connection stopped it, less than a day ago.
async function endOf(
  d: WatchDeps,
  thread: string,
  path: string,
  since: number,
): Promise<{ why: string; retry: boolean; limit?: number; cut?: boolean } | undefined> {
  const runs = await d.chats.runs(thread).catch(() => undefined);
  if (runs?.limit !== undefined) {
    const resetsAt = runs.limit ?? runs.ended + LIMIT_UNKNOWN_MS;
    if (d.ctx.now() < resetsAt + LIMIT_GIVE_UP_MS)
      return { why: 'a usage limit stopped the chat', retry: false, limit: resetsAt };
  }
  if (!runs?.last || runs.ended < since) return undefined;
  if (runs.last === 'failed') {
    return {
      why: `the chat's turn failed${runs.error ? `: ${runs.error}` : ' (a provider error)'}`,
      retry: true,
      cut: networkError(runs.error) && d.ctx.now() - runs.ended < OFFLINE_LIMIT_MS,
    };
  }
  if (runs.last === 'interrupted' || runs.last === 'cancelled') {
    return { why: 'the chat’s turn was interrupted before it wrote the file', retry: true };
  }
  return { why: `the turn ended without writing ${basename(path)}`, retry: false };
}

interface FileWait {
  watchId: string;
  sinceMs: number;
  capMs: number;
  reminded: boolean;
  retried: boolean;
  backMs?: number | undefined; // StepData's
  checkpoint: Checkpoint;
  what: string;
}

// The chats this one started that still have a run going: its turn may end while they work, and their end wakes it.
async function helpersOf(d: WatchDeps, thread: string): Promise<string[]> {
  const runs = await d.chats.runs(thread).catch(() => undefined);
  return [...new Set(runs?.going.map((r) => r.thread).filter((t) => t !== thread))];
}

// What the chat waits on while no run of it goes; a usage limit is waitOutLimit's, a question the owner's.
async function waitsOn(d: WatchDeps, thread: string): Promise<Waiting | null> {
  const waiting = await d.chats.waiting(thread).catch(() => null);
  return waiting && waiting.kind !== 'limit' && waiting.kind !== 'question' ? waiting : null;
}

// Whether the chat is still changing its PR through work it waits on. Waiting on the PR's own checks, or on a schedule,
// its change is made.
async function stillChanging(d: WatchDeps, thread: string): Promise<boolean> {
  const waiting = await waitsOn(d, thread);
  return waiting !== null && waiting.kind !== 'pr' && waiting.kind !== 'schedule';
}

// When the turn asked for at `asked` began: now while it still waits its turn, else its start (never before `since`).
// Without its run among the open ones (a continuation after a restart), the newest open one stands for it.
async function turnBegun(d: WatchDeps, thread: string, since: number, asked: number): Promise<number> {
  const turns = (await d.chats.runs(thread).catch(() => undefined))?.turns ?? [];
  const ours = turns.findLast((t) => t.asked <= asked) ?? turns.at(-1);
  if (!ours) return since;
  return ours.started ? Math.max(since, ours.started) : d.ctx.now();
}

// Waits for the chat and the helpers it started to end and hands back its file. When it is missing then: one reminder, whose turn has
// REMIND_START_MS to start and then the cap to finish; a Missing (with why) when still not there. A turn a provider
// error or an interruption cut is tried again once, from the top of its step, after RETRY_AFTER_MS (Later). 'late'
// when the chat ran past its cap (it is stopped, its helpers too); STOPPED once the owner stopped the watch (a look into a claim runs
// after the window ends, so only a Stop ends a step).
async function fileOf(d: WatchDeps, thread: string, path: string, o: FileWait): Promise<unknown> {
  let remindedAt: number | undefined = o.reminded ? d.ctx.now() : undefined;
  let after = o.reminded ? o.sinceMs : 0; // a turn ended after this is the reminder's (a reminder from before a crash: its start is unknown)
  let answered = false; // the reminder's turn was seen running, or ended after it was sent
  let helpedAt: number | undefined; // a helper was last seen working then, and the chat has not run since
  let since = o.sinceMs; // the cap's clock: from when the turn asked for really began
  const missing = async (why: string, retry: boolean): Promise<Missing> => {
    if (retry && !o.retried) {
      await o.checkpoint({ sent: false, reminded: false, retried: true });
      throw new Later(d.ctx.now() + RETRY_AFTER_MS);
    }
    return new Missing(why);
  };
  const stopLate = async (): Promise<'late'> => {
    const helpers = await helpersOf(d, thread);
    for (const chat of [thread, ...helpers]) await d.chats.stop(chat).catch(() => undefined);
    return 'late';
  };
  // what was sent and T3 holds in the queue is cancelled: it would run once nobody waits for it
  const unsent = () => d.chats.unqueue(thread).catch(() => undefined);
  let lookedAt = d.ctx.now();
  let saidWait = '';
  // A usage limit is no failure: the step goes back to the queue until the reset and looks again, its cap's clock
  // starting then, the watch saying when.
  const waitOutLimit = async (resetsAt: number): Promise<never> => {
    const at = Math.max(resetsAt + LIMIT_AFTER_MS, d.ctx.now() + MINUTE_MS);
    const said = `waiting for the usage limit to reset at ${prompts.clock(at)}`;
    if (store.watchRow(d, o.watchId)?.log.at(-1)?.what !== said) store.log(d, o.watchId, 'the agent', said);
    await holdWindow(d, o.watchId, at);
    await o.checkpoint({ sinceMs: at });
    throw new Later(at);
  };
  // A turn a lost connection cut is continued by the agent's waits once it is back, so the step waits for that; a chat
  // they have not continued OFFLINE_GIVE_UP_MS after the return goes on as any failed turn does.
  const waitOutCut = async (): Promise<void> => {
    const online = await d.online();
    const now = d.ctx.now();
    const backMs = online ? (o.backMs ?? now) : undefined;
    if (backMs !== undefined && now - backMs >= OFFLINE_GIVE_UP_MS) return;
    if (!online) await holdOffline(d, o.watchId);
    await o.checkpoint({ backMs });
    throw new Later(now + OFFLINE_LOOK_MS);
  };
  let seenAt = d.ctx.now();
  for (;;) {
    going(d.stopped);
    if ((store.watchRow(d, o.watchId)?.state ?? 'stopped') === 'stopped') return STOPPED;
    const at = d.ctx.now();
    if (!(await d.online())) {
      // time offline counts toward no limit
      since += at - seenAt;
      if (remindedAt !== undefined) remindedAt += at - seenAt;
    }
    seenAt = at;
    if (await d.chats.running(thread)) {
      answered ||= remindedAt !== undefined;
      helpedAt = undefined;
      if (remindedAt === undefined) since = await turnBegun(d, thread, since, o.sinceMs);
      if (d.ctx.now() - since > o.capMs) return stopLate();
      await pause(d.stopped, d.pollMs);
      continue;
    }
    if (d.files.exists(path)) return readJsonLoose(path) ?? { unreadable: true };
    const waited = d.ctx.now() - lookedAt;
    lookedAt = d.ctx.now();
    const waiting = await waitsOn(d, thread);
    if (waiting) {
      // nothing is missing yet: its caps and the reminder's time to start do not run
      since += waited;
      if (remindedAt !== undefined) remindedAt += waited;
      const long = waitedLong(waiting, d.ctx.now());
      const said = long ? longWaitNote(waiting) : waitingWords(waiting);
      if (said !== saidWait) store.log(d, o.watchId, 'the agent', said);
      saidWait = said;
      await pause(d.stopped, d.pollMs);
      continue;
    }
    const helping = (await helpersOf(d, thread)).length > 0;
    if (helping) helpedAt = d.ctx.now();
    if (helpedAt !== undefined && d.ctx.now() - helpedAt < WAKE_START_MS) {
      if (d.ctx.now() - since > o.capMs) return stopLate();
      await pause(d.stopped, d.pollMs);
      continue;
    }
    if (remindedAt === undefined) {
      const ended = await endOf(d, thread, path, o.sinceMs);
      if (ended?.limit !== undefined) return waitOutLimit(ended.limit);
      if (ended?.cut) await waitOutCut();
      if (ended?.retry) return missing(ended.why, true);
      await d.chats.send(thread, briefs.waitingFor('The watch', path, o.what));
      remindedAt = d.ctx.now();
      after = remindedAt;
      await o.checkpoint({ reminded: true });
      await pause(d.stopped, d.pollMs);
      continue;
    }
    // the reminder is in: its turn may not have started yet (queued, or the chat server slow)
    const ended = await endOf(d, thread, path, after);
    if (ended?.limit !== undefined) return waitOutLimit(ended.limit);
    if (ended?.cut) await waitOutCut();
    answered ||= ended !== undefined;
    if (answered)
      return missing(ended?.why ?? `the turn ended without writing ${basename(path)}`, ended?.retry ?? false);
    if (d.ctx.now() - since > o.capMs) {
      await unsent();
      return 'late';
    }
    if (d.ctx.now() - remindedAt >= REMIND_START_MS) {
      await unsent();
      return missing(`the reminder to write ${basename(path)} was never answered: its turn did not start`, false);
    }
    await pause(d.stopped, d.pollMs);
  }
}

// The same, the chat then out of the owner's list until the watch writes to it again.
async function awaitFile(d: WatchDeps, thread: string, path: string, o: FileWait): Promise<unknown> {
  const got = await fileOf(d, thread, path, o);
  await restWatchChat(d, thread);
  return got;
}

export const BUSY_WAIT_MS = MINUTE_MS;

// A step never talks over another: while the watch's chat is in a turn (a wake, a fix, a look, or the owner), it waits.
async function whenFree(d: WatchDeps, thread: string): Promise<void> {
  if (thread && (await d.chats.running(thread))) throw new Later(d.ctx.now() + BUSY_WAIT_MS);
}

// The watches whose chat a wake or a fix holds: a watch's chat takes one of them at a time (other watches are not held).
const inChat = new Set<string>();

// Runs a chat step alone in its watch's chat; another step of that watch waits a minute and tries again.
async function aloneInChat<T>(d: WatchDeps, watchId: string, run: () => Promise<T>): Promise<T> {
  if (inChat.has(watchId)) throw new Later(d.ctx.now() + BUSY_WAIT_MS);
  inChat.add(watchId);
  try {
    return await run();
  } finally {
    inChat.delete(watchId);
  }
}

// No prompt goes to a chat while the internet is down: the step goes back to the queue.
async function whenOnline(d: WatchDeps): Promise<void> {
  if (!(await d.online())) throw new Later(d.ctx.now() + OFFLINE_LOOK_MS);
}

// A new chat of the watch in the repository's checkout, beside the other watches' chats.
async function openChat(d: WatchDeps, w: store.WatchRow, title: string, prompt: string) {
  await whenOnline(d);
  const started = await startWatchChat(d, await projectOf(d, w.repo), title, prompt, 'standard');
  if ('thread' in started) await groupChat(d, started.thread);
  return started;
}

// A step after something was found (triage, a look into a claim, the fix): the watch's own chat, opened by the first of
// them, set to the standard tier's model first, so this turn runs on it whatever the chat ran before; its thread and that model.
async function tellStandard(
  d: WatchDeps,
  w: store.WatchRow,
  prompt: string,
): Promise<{ thread: string; model: string } | { error: string }> {
  await whenOnline(d);
  await whenFree(d, w.thread);
  if (!w.thread) {
    const opened = await openChat(d, w, `Watch #${w.number}: ${w.title}`, prompt);
    if ('error' in opened) return opened;
    store.patchWatch(d, w.id, { thread: opened.thread });
    return { thread: opened.thread, model: await d.t3.model(opened.thread) };
  }
  await d.chats.unqueue(w.thread).catch(() => undefined); // an earlier step's held message would run after this one
  await d.t3.standard(w.thread);
  const model = await d.t3.model(w.thread);
  const sent = await d.chats.send(w.thread, prompt);
  if (!sent.ok) return { error: `T3 did not take it: ${sent.why}` };
  return { thread: w.thread, model };
}

// The watch with a chat that takes messages: one archived or deleted in T3 is dropped, so the next turn opens a new one
// from the watch's record.
async function liveChat(d: WatchDeps, id: string): Promise<store.WatchRow> {
  const w = must(d, id);
  if (!w.thread || !(await d.t3.gone(w.thread))) return w;
  store.patchWatch(d, id, { thread: '' });
  store.log(d, id, 'agentlab', 'its chat is gone from T3: opening a new one');
  return must(d, id);
}

// The setup, in a chat of its own that ends with it: reading the PR and the connectors never reaches the watch's chat,
// which starts from the record. Each go at it is a fresh chat.
export async function explore(
  d: WatchDeps,
  data: { watchId: string } & StepData,
  checkpoint: Checkpoint,
): Promise<void> {
  const w = must(d, data.watchId);
  if (w.state !== 'mapping') return;
  const file = join(folder(d, w.id), 'watch.json');
  let thread = setupOf(w);
  let sinceMs = data.sinceMs ?? d.ctx.now();
  if (!data.sent) {
    d.files.make(folder(d, w.id), 0o700);
    d.files.remove(file);
    const pr = await prInfo(d.gh, w.repo, w.number).catch(() => undefined);
    const body = await prBody(d.gh, w.repo, w.number);
    const diff = await prDiff(d.gh, w.repo, w.number);
    const prompt = prompts.explorePrompt({
      watch: w,
      body,
      diff,
      files: pr?.files ?? [],
      config: w.config ?? undefined,
      connectors: connectorList(d.ctx),
      handover: file,
    });
    const told = await openChat(d, w, `Setup of watch #${w.number}: ${w.title}`, prompt);
    if ('error' in told) {
      store.move(d, w.id, {
        type: 'failed',
        detail: `Could not start the exploration chat: ${told.error}`,
      });
      store.notify(d, w.id, 'needs', prompts.say.error(must(d, w.id)));
      askBatch(d, must(d, w.id));
      return;
    }
    thread = told.thread;
    sinceMs = d.ctx.now();
    store.patchWatch(d, w.id, { setup: thread, models: { ...w.models, explore: await d.t3.model(thread) } });
    await checkpoint({ sent: true, sinceMs });
  }
  await handOver(d, w.id, thread, file, {
    sinceMs,
    reminded: Boolean(data.reminded),
    retried: Boolean(data.retried),
    backMs: data.backMs,
    checkpoint,
  });
  askBatch(d, must(d, w.id)); // a PR that couldn't be read no longer holds the others' sheet
}

// The plan the PRs started together share, asked once nothing of the batch is still being looked into and again when
// what it shows changed: one notice where the batch was called (the hub shows the same sheet from the watches).
function askBatch(d: WatchDeps, w: store.WatchRow): void {
  if (!w.batch) return;
  const s = sheet.standing(d, w);
  if (!s.ready || store.batchAsked(d, w.batch) === s.seen) return;
  store.saveBatch(d, w.batch, s.seen);
  const [lead] = s.pending;
  if (!lead) return;
  const plans = s.pending.map(store.planOf);
  const tools: ReadTools = {};
  for (const p of plans)
    for (const [server, names] of Object.entries(p.tools ?? {})) {
      tools[server] = [...new Set([...(tools[server] ?? []), ...names])].sort();
    }
  const words = prompts.say.confirmBatch({
    numbers: s.pending.map((m) => m.number),
    reads: sheet.unionOf(plans),
    tools,
    asks: plans.flatMap((p) => p.asks),
    left: s.left.flatMap((l) =>
      l.watch.context.need ? [{ number: l.watch.number, kind: l.watch.context.need.kind }] : [],
    ),
  });
  store.notify(d, lead.id, 'needs', words, [
    { action: 'confirm', label: 'Allow', hit: '', seen: s.seen },
    { action: 'stop', label: 'Stop all', hit: 'all', seen: '' },
  ]);
}

// The PR's description and its linked issues' text, for the claims (data, quoted to the chat).
async function prBody(gh: Gh, repo: string, number: number): Promise<string> {
  const r = await gh(pulls.view({ repo, number }, ['body', 'closingIssuesReferences']));
  if (r.code) return '';
  const got = viewed(r.out) ?? {};
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  const linked = records(got['closingIssuesReferences'])
    .map((x) => {
      const n = typeof x['number'] === 'number' ? x['number'] : 0;
      return `Linked issue #${n}: ${text(x['title'])}\n${text(x['body']).slice(0, 3000)}`;
    })
    .join('\n\n');
  return `${text(got['body']).slice(0, 8000)}${linked ? `\n\n${linked}` : ''}`;
}

// The exploration's hand-over: its claims and what else to look for stored for validation, or why it can't watch.
async function handOver(
  d: WatchDeps,
  id: string,
  thread: string,
  file: string,
  o: { sinceMs: number; reminded: boolean; retried: boolean; backMs?: number | undefined; checkpoint: Checkpoint },
): Promise<void> {
  const got = await awaitFile(d, thread, file, {
    ...o,
    watchId: id,
    capMs: CAPS.exploreMs,
    what: 'the claims and what to check',
  });
  if (got === STOPPED || must(d, id).state !== 'mapping') return; // stopped meanwhile
  if (got === 'late' || got instanceof Missing) {
    const detail =
      got === 'late'
        ? 'the exploration ran past 15 minutes and was stopped'
        : `the exploration ended without handing over its claims: ${got.why}`;
    store.move(d, id, { type: 'failed', detail });
    store.notify(d, id, 'needs', prompts.say.error(must(d, id)));
    return;
  }
  const parsed = Handover.safeParse(got);
  if (!parsed.success) {
    if (!o.reminded) {
      d.files.remove(file);
      await d.chats.send(thread, briefs.unparsable(file, parsed.error.message.slice(0, 1500)));
      await o.checkpoint({ reminded: true });
      return handOver(d, id, thread, file, { ...o, reminded: true });
    }
    store.move(d, id, {
      type: 'failed',
      detail: 'the exploration handed over claims that do not parse',
    });
    return;
  }
  const h = parsed.data;
  const w = must(d, id);
  // the signal that worked for this repository stays, but for GitHub's own the exploration may name the one of this
  // PR's app; a connected tool's, which the owner approved, is never swapped nor swapped in
  const own = w.config?.release;
  const release = own && (own.kind === 'mcp' || h.release?.kind === 'mcp') ? own : (h.release ?? own);
  const known = w.config ?? { hours: w.context.hours, learned: '', production: [] };
  const config: RepoConfig | null = release ? { ...known, release } : null;
  // how production is named: this exploration's word, else what the repository's earlier watches learned
  const production = h.production.length ? h.production : (config?.production ?? []);
  store.patchWatch(d, id, {
    noSignal: h.no_signal,
    config: config ? { ...config, learned: h.learned || config.learned, production } : null,
    plan: { reads: readsOf([...h.claims, ...h.watch_for]), watchFor: h.watch_for, production },
  });
  const check = commandCheck(d, w);
  const written = commandsOf(w.context.steps);
  const manual: typeof h.manual_steps = [];
  for (const m of h.manual_steps) {
    const { step, unwritten } = await vetted(m, written, check);
    manual.push(unwritten ? { ...step, when: '', why: UNWRITTEN } : step);
  }
  store.patchSteps(d, id, (steps) => withManual(steps, manual));
  if (!h.claims.some((c) => !c.cannot_observe) && !h.watch_for.length) {
    const detail = h.cannot_see || 'no connected tool shows this service in production';
    store.move(d, id, { type: 'no_signal', detail });
    store.notify(d, id, 'needs', prompts.say.noSignal(must(d, id)));
    return;
  }
  d.repo.dropClaims(id);
  const claim = freshClaim();
  for (const c of h.claims) {
    d.repo.addClaim({
      id: `${id}/${c.id}`,
      watchId: id,
      spec: c,
      state: 'proposed',
      context: claim.context,
    });
  }
  for (const row of store.claimsOf(d, id)) {
    if (row.spec.cannot_observe) setAsideUnconfirmable(d, id, row, row.spec.cannot_observe);
  }
  store.move(d, id, { type: 'mapped' });
  await d.jobs.add('watch-validate', { watchId: id }, { id: `validate-${id}-${Date.now()}` });
}

// A claim no data source can ever show is set aside by the watch itself, with its reason; it never holds the watch.
function setAsideUnconfirmable(d: WatchDeps, watchId: string, claim: store.ClaimRow, why: string): void {
  const type = claim.state === 'proposed' ? 'unobservable' : 'unconfirmable';
  store.moveClaimRow(d, claim, { type, why });
  store.log(d, watchId, 'agentlab', `set aside "${claim.spec.text}": it can't be checked from production (${why})`);
}

// Every connector these read, once each, sorted.
const readsOf = (items: { reads: string[] }[]) => [...new Set(items.flatMap((i) => i.reads))].sort();

// --- validation ------------------------------------------------------------------------------------------------------

async function toolOf(
  d: WatchDeps,
  server: string,
  tool: string,
  tools: Map<string, Tool[]>,
): Promise<Tool | undefined> {
  let list = tools.get(server);
  if (!list) {
    list = await d.mcp.tools(server);
    tools.set(server, list);
  }
  return list.find((t) => t.name === tool);
}

// Why a check can't follow this (a claim, or something to look for): it says not how, reads nothing, or reads what
// isn't a connector of this agent; '' when it can.
function unfollowable(id: string, item: { how: string; reads: string[] }, known: Set<string>): string {
  if (!item.how.trim()) return `${id}: it doesn’t say how a check sees it in production`;
  if (!item.reads.length) return `${id}: it names no connector a check reads`;
  const unknown = item.reads.filter((r) => !known.has(r));
  return unknown.length ? `${id}: ${unknown.join(', ')} isn’t a connector of this agent` : '';
}

// The tools a check may call on each of these connectors, by name.
async function readToolsOf(d: WatchDeps, servers: string[]): Promise<ReadTools> {
  const tools: ReadTools = {};
  for (const server of servers) tools[server] = readTools(await d.mcp.tools(server));
  return tools;
}

// Whether an Allow of a connector (none, or one naming its tools) leaves out a tool a check could call.
const unallowed = (allow: { tools: string[] } | undefined, live: string[]) =>
  !allow || live.some((t) => !allow.tools.includes(t));

// The read tools a check may call, allowed by the watch itself for each connector whose Allow doesn't name them all,
// said once in its log.
function allowReads(d: store.Store, w: store.WatchRow, readable: ReadTools): void {
  for (const server of w.plan.reads) {
    const tools = readable[server] ?? [];
    if (!unallowed(store.approvedRead(d, w.repo, server), tools)) continue;
    store.approveReads(d, w.repo, server, tools);
    store.log(
      d,
      w.id,
      'agentlab',
      `allowed reading ${server} automatically: ${tools.join(', ') || 'no tools'} (read-only)`,
    );
  }
}

// A connected tool as the release signal: may code call it? '' yes, 'asks' not before the owner approves, else why not.
async function signalTrust(
  d: WatchDeps,
  repo: string,
  config: RepoConfig | null,
  tools: Map<string, Tool[]>,
): Promise<string> {
  const s = config?.release;
  if (s?.kind !== 'mcp') return '';
  const tool = await toolOf(d, s.server, s.tool, tools).catch(() => undefined);
  if (!tool) return `the release signal: ${s.server} has no tool ${s.tool}`;
  const call = { server: s.server, tool: s.tool, args: s.args };
  const trust = trustOf(tool, store.approvedTool(d, repo, call)); // never 'approved' when marked destructive
  if (trust === 'refused') return `the release signal: ${s.server} marks ${s.tool} as one that changes things`;
  return trust === 'asks' ? 'asks' : '';
}

export async function validate(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = must(d, data.watchId);
  if (w.state !== 'validating') return;
  const tools = new Map<string, Tool[]>();
  const known = new Set(connectorList(d.ctx).map((c) => c.name));
  const failures: string[] = [];
  const dropped = new Map<string, string>(); // a claim's id -> why a check can't follow it
  for (const c of store.claimsOf(d, w.id)) {
    if (c.state !== 'proposed') continue;
    const wrong = unfollowable(c.spec.id, c.spec, known);
    if (wrong) dropped.set(c.spec.id, wrong);
  }
  const watchFor = w.plan.watchFor.filter((f) => {
    const wrong = unfollowable(`"${f.title}"`, f, known);
    if (wrong) failures.push(wrong);
    return !wrong;
  });
  failures.push(...dropped.values());
  const signal = await signalTrust(d, w.repo, w.config, tools);
  if (signal && signal !== 'asks') failures.push(signal);
  if (failures.length && setupOf(w) && store.snapshotOf(must(d, w.id)).can({ type: 'repair' })) {
    const file = join(folder(d, w.id), 'watch.json');
    d.files.remove(file);
    if ((await d.chats.send(setupOf(w), prompts.repairPrompt(failures, file))).ok) {
      store.move(d, w.id, { type: 'repair' });
      await d.jobs.add(
        'watch-explore',
        { watchId: w.id, sent: true, sinceMs: d.ctx.now() },
        { id: `explore-${w.id}-repair` },
      );
      return;
    }
  }
  // a release signal still refused after the repair round is dropped, and the watch follows GitHub deployments
  if (signal && signal !== 'asks' && w.config) {
    const release = { kind: 'github-deployment' as const, environment: 'production' };
    store.patchWatch(d, w.id, { config: { ...w.config, release } });
    store.log(d, w.id, 'agentlab', `${signal}: following GitHub deployments to production instead`);
  }
  // a claim a check still can't follow after the repair round can't be checked
  for (const c of store.claimsOf(d, w.id)) {
    const wrong = dropped.get(c.spec.id);
    if (c.state === 'proposed' && wrong) setAsideUnconfirmable(d, w.id, c, wrong);
  }
  const followed = store.claimsOf(d, w.id).filter((c) => c.state === 'proposed');
  const reads = readsOf([...followed.map((c) => c.spec), ...watchFor]);
  store.patchWatch(d, w.id, { plan: { ...w.plan, reads, watchFor } });
  if (!followed.length && !watchFor.length) {
    store.move(d, w.id, {
      type: 'no_signal',
      detail: `Nothing a check can follow: ${failures.join('; ')}`.slice(0, 500),
    });
    store.notify(d, w.id, 'needs', prompts.say.noSignal(must(d, w.id)));
    await schedule(d, w.id);
    return;
  }
  // a connector that isn't signed in holds it on the owner before anything runs
  const signedOut = reads.find((r) => specOf(d.ctx, r) === 'not_signed_in');
  if (signedOut) {
    store.move(d, w.id, {
      type: 'signin_lost',
      server: signedOut,
      detail: `${signedOut} isn’t signed in`,
    });
    store.notify(d, w.id, 'needs', prompts.say.signin(must(d, w.id), signedOut));
    await schedule(d, w.id);
    return;
  }
  if (!w.config) {
    const release = { kind: 'github-deployment' as const, environment: 'production' };
    const production = w.plan.production ?? [];
    store.patchWatch(d, w.id, {
      config: { release, hours: w.context.hours, learned: '', production },
    });
  }
  const s = w.config?.release;
  const asks: Ask[] = signal === 'asks' && s?.kind === 'mcp' ? [{ server: s.server, tool: s.tool, args: s.args }] : [];
  // each connector's read tools are allowed by the watch itself (again when one is added); only a release tool that
  // isn't read-only asks the owner
  const readable = await readToolsOf(d, reads);
  const confirm = asks.length > 0;
  store.patchWatch(d, w.id, { asks, plan: { ...w.plan, reads, watchFor, tools: readable } });
  if (!confirm) allowReads(d, must(d, w.id), readable);
  const after = must(d, w.id);
  if (!confirm && after.config) store.keepConfig(d, w.repo, after.config, 'its last watch');
  const state = store.move(d, w.id, { type: 'validated', confirm });
  if (state !== 'needs_you' || dropped.size)
    store.notify(d, w.id, 'started', prompts.say.armed(after, followed.length, dropped.size));
  if (state === 'needs_you') askConfirmOf(d, must(d, w.id));
  await afterMove(d, w.id);
}

// The owner asked for the plan: a watch alone is asked now; a batch member's is part of the sheet the batch shares, which
// goes out with the next look at the watches (schedule) once every PR of it has been read.
function askConfirmOf(d: store.Store, w: store.WatchRow): void {
  if (w.batch) store.saveBatch(d, w.batch, '');
  else askConfirm(d, w);
}

// The confirm's card: the connectors its checks read with their read tools by name and the exact calls it asks for, and
// an Allow whose value carries their hash, so it approves only those.
function askConfirm(d: store.Store, w: store.WatchRow): void {
  store.notify(d, w.id, 'needs', prompts.say.confirm(w), [
    {
      action: 'confirm',
      label: 'Allow',
      hit: '',
      seen: planSeen(w.repo, w.plan.reads, w.asks, w.plan.tools),
    },
    { action: 'stop', label: 'Stop watching', hit: '', seen: '' },
  ]);
}

// --- release ---------------------------------------------------------------------------------------------------------

export async function release(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = store.watchRow(d, data.watchId);
  if (!w || watchOver(w.state)) {
    if (w) await schedule(d, w.id);
    return;
  }
  const pr = await prInfo(d.gh, w.repo, w.number);
  store.patchWatch(d, w.id, {
    pr: stagesOf(pr),
    ...(pr.title && pr.title !== w.title ? { title: pr.title } : {}),
    ...(pr.author ? { author: pr.author } : {}),
  });
  if (pr.state === 'CLOSED' && store.moveIf(d, w.id, { type: 'closed' })) {
    tellEnd(d, must(d, w.id), prompts.say.expired(must(d, w.id), 'it was closed without merging'));
    await schedule(d, w.id);
    return;
  }
  const landed =
    pr.state === 'MERGED' && !w.context.merged && Boolean(store.moveIf(d, w.id, { type: 'merged', sha: pr.mergeSha }));
  const now = must(d, w.id);
  const settled = settledConfig(now);
  if (now.context.merged && settled) {
    const released = now.context.releasedAt > 0;
    const seen = await releaseSeen(
      d.gh,
      d.mcp,
      w.repo,
      settled.release,
      now.context.mergeSha || pr.mergeSha,
      released,
      approvedFor(d, w.repo, settled.release),
    ).catch((error: unknown) => {
      if (!(error instanceof SignalRefused)) throw error;
      // a tool code may no longer call: this watch and the repository's next ones follow GitHub deployments
      const release = { kind: 'github-deployment' as const, environment: 'production' };
      const config = { ...settled, release };
      store.patchWatch(d, w.id, { config });
      if (store.repoConfig(d, w.repo)) store.keepConfig(d, w.repo, config, 'agentlab');
      store.log(d, w.id, 'agentlab', `the release signal: ${error.message}; following GitHub deployments instead`);
      return { kind: 'waiting' as const, saw: 'switched to GitHub deployments' };
    });
    if (seen.kind === 'released' && store.moveIf(d, w.id, { type: 'released', at: seen.at })) {
      store.log(d, w.id, 'agentlab', `in production: ${seen.label}`);
      tellReleased(d, must(d, w.id));
    } else if (seen.kind === 'rolled_back' && store.moveIf(d, w.id, { type: 'rolled_back', at: seen.at })) {
      store.notify(d, w.id, 'severe', prompts.say.rolledBack(must(d, w.id), seen.label));
    } else if (seen.kind === 'redeployed') store.moveIf(d, w.id, { type: 'redeployed' });
  }
  await followFixes(d, w.id);
  const after = must(d, w.id);
  if (landed && !after.context.releasedAt)
    store.notify(d, w.id, 'released', prompts.say.landed(after), [], { tone: 'wait' });
  if (!after.context.releasedAt && d.ctx.now() - after.created > AGE_MS && store.moveIf(d, w.id, { type: 'aged' })) {
    tellEnd(d, must(d, w.id), prompts.say.expired(must(d, w.id), 'it was not released within 7 days'));
  }
  await afterMove(d, w.id);
}

// "In production"; the owner's words lead with the PR's own steps for them (`ask`: the companion brings those to the
// owner's own chat), which no other chat is told.
function tellReleased(d: WatchDeps, w: store.WatchRow): void {
  const steps = openStepsOf(d, w);
  const text = prompts.say.released(w);
  if (!steps.length) store.notify(d, w.id, 'released', text);
  else
    store.notify(d, w.id, 'released', text, decideButtons(steps), {
      owner: prompts.say.releasedAsks(w, steps, d.ctx.now()),
      tone: 'ask',
    });
}

// A notice's buttons for the one decision it asks, the recommended option first; several are answered on the hub.
function decideButtons(steps: Step[]): NoticeButton[] {
  const [step, ...more] = steps.filter((s) => s.decision);
  if (!step?.decision || more.length) return [];
  return step.decision.options.map((o) => ({
    action: 'decide',
    label: prompts.chatText(o.label, 40),
    hit: step.id,
    seen: o.label,
  }));
}

// A watch that ends: the owner's words lead with the steps nobody marked done, so none is lost with it.
function tellEnd(d: WatchDeps, w: store.WatchRow, text: string, tone?: NoticeTone): void {
  const left = leftStepsOf(d, w);
  const more = left.length
    ? { owner: prompts.say.left(text, left, d.ctx.now()), tone: 'ask' as const }
    : tone
      ? { tone }
      : {};
  store.notify(d, w.id, 'summary', text, [], more);
}

// The release signal once validation passed and nothing waits for the owner's approval; null before.
const settledConfig = (w: store.WatchRow) =>
  w.state !== 'mapping' && w.state !== 'validating' && w.context.need?.kind !== 'confirm' ? w.config : null;

// Whether the owner approved a release tool of the signal for code to call.
const approvedFor = (d: store.Store, repo: string, signal: RepoConfig['release']) => (server: string, tool: string) =>
  signal.kind === 'mcp' && store.approvedTool(d, repo, { server, tool, args: signal.args });

// The fixes followed on GitHub: one waiting for the owner that they merged there ends its wait, one closed there
// unmerged is declined, and a colleague's PR the watch adopted is also followed while it is reviewed, for its head
// moving (reviewed again) and, once merged, to production.
async function followFixes(d: WatchDeps, id: string): Promise<void> {
  const config = settledConfig(must(d, id));
  for (const hit of store.hitsOf(d, id)) {
    if (hit.fixState === 'merged' && hit.fixContext?.pr && config) await followRelease(d, id, hit, config);
    else await followFix(d, id, hit);
    await takeCard(d, hit.id);
  }
}

// A card Docket filed late is linked also once its fix waits for the owner or is over, when nothing else looks.
async function takeCard(d: WatchDeps, hitId: string): Promise<void> {
  const c = store.hitRow(d, hitId)?.fixContext;
  if (!c?.run || c.card) return;
  const card = (await d.runs.look(c.run))?.card;
  if (card) store.patchFix(d, hitId, { card });
}

// One fix's PR as GitHub shows it now; true when the fix moved on because of it.
async function followFix(d: WatchDeps, id: string, hit: store.HitRow): Promise<boolean> {
  const c = hit.fixContext;
  const adopted = Boolean(c?.adopted);
  const declined = hit.fixState === 'declined' && !adopted; // still open on GitHub, the owner may have it changed
  // one with no run has nobody else looking at its PR
  const watched =
    declined ||
    hit.fixState === 'waiting_owner' ||
    (!c?.run && (hit.fixState === 'pr_open' || hit.fixState === 'changes_asked'));
  if (!c?.pr || !watched) return false;
  const pr = await prInfo(d.gh, c.pr.repo, c.pr.number).catch(() => undefined);
  const by = adopted ? 'someone' : 'the owner'; // a colleague's PR may be merged or closed by anyone
  if (pr?.state === 'MERGED') {
    store.moveFixRow(d, hit.id, { type: 'merged' });
    store.fixOver(d, id);
    store.log(d, id, by, `merged the fix ${pr.url} on GitHub`);
  } else if (pr?.state === 'CLOSED') {
    if (declined) return false;
    store.moveFixRow(d, hit.id, { type: 'decline', by: `${by} on GitHub` });
    store.fixOver(d, id);
    store.log(d, id, by, `closed the fix ${pr.url} on GitHub without merging`);
  } else if (pr?.head && pr.head !== c.sha) {
    const thread = must(d, id).thread;
    // still changing it, itself or through a helper: reviewed once they are done
    if (
      !adopted &&
      !c.run &&
      thread &&
      ((await d.chats.running(thread)) || (await helpersOf(d, thread)).length || (await stillChanging(d, thread)))
    )
      return false;
    if (declined) {
      const { state } = must(d, id);
      if (state !== 'watching' && state !== 'fixing') return false;
      store.moveIf(d, id, { type: 'fix_late' });
    }
    store.moveFixRow(d, hit.id, { type: 'moved', sha: pr.head });
    store.log(d, id, 'agentlab', `the fix ${pr.url} has a new commit: reviewing it again`);
    // a fix of its own run is reviewed again by that run, which the watch follows on
    if (c.run) await lookAgain(d, hit);
    else await d.jobs.add('watch-fix', { watchId: id, hitId: hit.id }, headJob(hit.id, pr.head));
  } else return false;
  return true;
}

// The hit, other than `not`, whose fix is that PR: the one that saw it furthest, so a fact about it is told once.
function holderOf(d: store.Store, watchId: string, number: number, not = ''): store.HitRow | undefined {
  return store
    .hitsOf(d, watchId)
    .filter((h) => h.id !== not && h.fixContext?.pr?.number === number)
    .filter((h) => h.fixState !== 'dismissed' && h.fixState !== 'failed')
    .sort((a, b) => (b.fixContext?.releasedAt ?? 0) - (a.fixContext?.releasedAt ?? 0))[0];
}

// When that PR was seen in production as a fix of this watch, 0 before.
const fixLiveAt = (d: store.Store, watchId: string, number: number) =>
  holderOf(d, watchId, number)?.fixContext?.releasedAt ?? 0;

// A merged fix followed to production like the watched PR: once the release signal shows a deploy with its merge
// commit, the issue is checked for stopping.
async function followRelease(d: WatchDeps, id: string, hit: store.HitRow, config: RepoConfig): Promise<void> {
  const w = must(d, id);
  const pr = hit.fixContext?.pr;
  if (!pr) return;
  const known = fixLiveAt(d, id, pr.number);
  if (known) {
    store.moveFixRow(d, hit.id, { type: 'released', at: known });
    return;
  }
  const merged = await prInfo(d.gh, pr.repo, pr.number).catch(() => undefined);
  if (!merged?.mergeSha) return;
  const seen = await releaseSeen(
    d.gh,
    d.mcp,
    w.repo,
    config.release,
    merged.mergeSha,
    false,
    approvedFor(d, w.repo, config.release),
  ).catch(() => undefined);
  if (seen?.kind !== 'released') return;
  store.moveFixRow(d, hit.id, { type: 'released', at: seen.at });
  store.log(d, id, 'agentlab', `the fix ${pr.url} is in production: ${seen.label}`);
  store.notify(d, id, 'fix', prompts.say.adoptedLive(w, pr.url));
}

// After a move: a release just seen starts its claims' checks, and the window's end is set (or reached).
async function afterMove(d: WatchDeps, id: string): Promise<void> {
  const w = must(d, id);
  if (CHECKING.has(w.state) && w.context.releasedAt) {
    for (const c of store.claimsOf(d, id)) if (c.state === 'proposed') store.moveClaimRow(d, c, { type: 'arm' });
  }
  if (w.context.endsAt && !watchOver(w.state)) {
    const delayMs = w.context.endsAt - d.ctx.now();
    if (delayMs <= 0) return end(d, { watchId: id });
    await d.jobs.add('watch-end', { watchId: id }, { id: `end-${id}-${w.context.endsAt}`, delayMs });
  }
  await schedule(d, id);
}

// The watch's job schedulers as its state needs them: the release poll and the checks (in production, not while
// production runs a deploy without the PR, nor after the window). A watch just done gets its verdict.
export async function schedule(d: WatchDeps, id: string): Promise<void> {
  const w = must(d, id);
  const releaseKey = `release-${id}`;
  const checkKey = `check-${id}`;
  if (watchOver(w.state)) {
    await d.jobs.unschedule(releaseKey);
    await d.jobs.unschedule(checkKey);
    // its chats out of the owner's way in T3, still there to read
    await settleOverWatch(d, w.thread, store.checksOf(d, id).at(-1)?.thread);
    // a fix still waiting (the owner never answered it) ends with its watch, its card no longer good
    for (const hit of store.hitsOf(d, id)) {
      if (hit.fixState === 'declined') await letGo(d, hit);
      if (!hit.fixState || !store.fixCan(hit, { type: 'stopped', why: '' })) continue;
      if (hit.fixState === 'merging') await d.jobs.cancel(mergeJob(hit.id));
      store.moveFixRow(d, hit.id, { type: 'stopped', why: `the watch ended: ${w.context.why}` });
      await letGo(d, hit);
    }
    if (w.state === 'done' && !w.summary) await finish(d, id);
    else if (w.state === 'done' && w.context.reopened === 'done') tellAgain(d, w);
    return;
  }
  await wakeForQueued(d, id);
  askBatch(d, w);
  const late = w.context.windowOver; // a fix waits on the owner after the window: only GitHub is followed
  const releaseEvery = late ? 10 : w.context.merged ? (w.context.releasedAt ? 5 : 2) : 10;
  await d.jobs.every(releaseKey, releaseEvery * MINUTE_MS, 'watch-release', { watchId: id });
  if (checking(w)) await d.jobs.every(checkKey, watchEveryMs(d, w), 'watch-check', { watchId: id });
  else await d.jobs.unschedule(checkKey);
}

const checking = (w: store.WatchRow) =>
  CHECKING.has(w.state) && w.context.releasedAt > 0 && !w.context.windowOver && !w.context.rollbackAt;

// --- the checks ------------------------------------------------------------------------------------------------------

// The folder the shared check chats run in: empty and made again for each new chat, never a repository's checkout, so a
// watched PR's `.claude` settings, hooks or allow rules (T3 starts Claude with its project settings) can't reach it.
export function checkFolder(d: WatchDeps): string {
  const folder = join(d.t3.checksRoot(), 'shared');
  d.files.clear(folder);
  d.files.make(folder);
  return folder;
}

// The watches that may be covered by a check turn.
const checkingWatches = (d: store.Store) => store.allWatches(d, 200).filter(checking);

// What the owner allowed the running watches' checks to read, by connector: each read tool some running watch's signed
// Allow names, of a connector that watch reads. The shared check chat is primed with it and the gate answers by it.
function allowedReads(d: store.Store): ReadTools {
  const tools: ReadTools = {};
  for (const w of store.allWatches(d, 200).filter((x) => !watchOver(x.state))) {
    for (const server of w.plan.reads) {
      const names = store.approvedRead(d, w.repo, server)?.tools;
      if (names) tools[server] = [...new Set([...(tools[server] ?? []), ...names])].sort();
    }
  }
  return tools;
}

// Whether a chat primed with `primed` names every tool a check may call now.
const covers = (primed: ReadTools, now: ReadTools) =>
  Object.entries(now).every(([server, names]) => names.every((n) => primed[server]?.includes(n)));

// The check chat all the running watches share, for the next turn: the one there is while it is fresh (fewer than
// CHECKS_PER_CHAT turns, under a day old, never compacted, its primer naming every tool a check may call now), else a
// new one, the old one settled; held to approval-required mode either way.
async function sharedChat(d: WatchDeps): Promise<{ thread: string; model: string } | { error: string }> {
  const last = store.lastCheckChat(d);
  const allowed = allowedReads(d);
  if (last) {
    const stale =
      last.turns >= CHECKS_PER_CHAT ||
      d.ctx.now() - last.opened >= CHECK_CHAT_MS ||
      !covers(last.tools, allowed) ||
      (await d.t3.compacted(last.thread));
    if (!stale) {
      if ((await d.t3.mode(last.thread)) !== d.t3.approvalMode) await d.t3.hold(last.thread);
      if ((await d.t3.mode(last.thread)) !== d.t3.approvalMode)
        return { error: 'its check chat isn’t in approval-required mode' };
      return { thread: last.thread, model: (await d.t3.model(last.thread)) || last.model };
    }
    await settleCheckChat(d, last.thread);
  }
  const n = store.checkChatCount(d) + 1;
  const opened = await d.t3.open(checkFolder(d), `Watch checks${n > 1 ? ` (${n})` : ''}`, prompts.checkPrimer(allowed));
  if ('error' in opened) return opened;
  if ((await d.t3.mode(opened.thread)) !== d.t3.approvalMode) {
    await settleCheckChat(d, opened.thread);
    return { error: 'T3 didn’t hold its new check chat to approval-required mode' };
  }
  store.saveCheckChat(d, opened.thread, allowed);
  await groupChat(d, opened.thread);
  return opened;
}

const swept = new WeakSet<object>();

// Once per process: the check chats still open from before each check settled its own.
async function settleOpenChecks(d: WatchDeps): Promise<void> {
  if (swept.has(d.repo)) return;
  swept.add(d.repo);
  const threads = store.allWatches(d, 200).flatMap((w) => store.checksOf(d, w.id).map((r) => r.thread));
  for (const thread of new Set(threads)) if (thread) await settleCheckChat(d, thread);
}

// The connector and tool of a request for an MCP tool, undefined for any other request.
function mcpCall(p: Pending): { server: string; name: string } | undefined {
  const m = /^mcp__([a-z][a-z0-9-]*)__(.+)$/.exec(p.tool);
  return p.kind === 'command' && m?.[1] && m[2] ? { server: m[1], name: m[2] } : undefined;
}

// A tool a check chat asks to run: '' when it may (a read tool, by name, of a connector some running watch's owner
// allowed, in the list their Allow showed, and still a read tool as its server lists it now), else what it was, for the
// refusal. Shell commands, file changes and every other tool are refused: a check reads logs and errors anyone can write
// into, so it may only read.
export async function gate(d: WatchDeps, p: Pending): Promise<string> {
  const call = mcpCall(p);
  if (!call) return p.tool || `a ${p.kind || 'tool'} request`;
  const { server, name } = call;
  const readers = store.allWatches(d, 200).filter((w) => !watchOver(w.state) && w.plan.reads.includes(server));
  if (!readers.length) return `${server} ${name} (a connector no running watch reads)`;
  const allows = readers.flatMap((w) => store.approvedRead(d, w.repo, server) ?? []);
  if (!allows.length) return `${server} ${name} (its read isn’t allowed yet)`;
  if (!allows.some((a) => a.tools.includes(name))) return `${server} ${name} (not in the tools you allowed)`;
  const tool = (await d.mcp.tools(server).catch(() => [] as Tool[])).find((t) => t.name === name);
  return tool && isReadTool(tool) ? '' : `${server} ${name} (not a read tool)`;
}

// What a turn's chat asked for that was refused: a connector tool it went on without, and the connector it was of.
interface Unread {
  words: string;
  server: string;
}

const CUT = Symbol('a lost connection cut the check turn');

type Came = { answer: unknown; unread: Unread[] } | { missed: string } | typeof STOPPED | typeof CUT;

// How long a turn covering `n` watches may run: more watches take longer to read.
const turnCapMs = (n: number) => CAPS.checkMs * Math.min(n, 3);

// Waits for the check's turn, over every watch it covers: each tool it asks for answered by the gate (a refused
// connector tool is declined and the turn goes on, what it couldn't read told with its answer; any other refused
// request stops the turn), its answer once it completes; a turn past its cap is stopped, and one whose every watch was
// stopped is too.
async function awaitCheck(d: WatchDeps, rows: store.CheckRow[]): Promise<Came> {
  const first = rows[0];
  if (!first) return { missed: 'it had nothing to check' };
  const unread: Unread[] = [];
  const answered = new Set<string>(); // T3's read can still list a request it took: it is answered once
  let lookedAt = d.ctx.now();
  let waitedMs = 0; // time it waited for something: not its turn's
  for (;;) {
    going(d.stopped);
    const live = rows.flatMap((r) => {
      const w = store.watchRow(d, r.watchId);
      return w && w.state !== 'stopped' ? [w] : [];
    });
    if (!live.length) {
      await d.chats.stop(first.thread).catch(() => undefined);
      return STOPPED;
    }
    for (const p of await d.t3.pending(first.thread)) {
      if (answered.has(p.requestId)) continue;
      const refused = await gate(d, p);
      if (!refused) {
        // one T3 didn't take is answered again on the next pass; past the turn's cap it is stopped
        await d.t3
          .respond(first.thread, p.requestId, 'accept')
          .then(() => answered.add(p.requestId))
          .catch(() => undefined);
        continue;
      }
      answered.add(p.requestId);
      await d.t3.respond(first.thread, p.requestId, 'decline').catch(() => undefined);
      const call = mcpCall(p);
      if (call) {
        for (const w of live) store.log(d, w.id, 'agentlab', `a check asked for ${refused}: refused`);
        unread.push({ words: refused, server: call.server });
        continue;
      }
      await d.chats.stop(first.thread).catch(() => undefined);
      for (const w of live) store.log(d, w.id, 'agentlab', `a check asked for ${refused}: refused and stopped`);
      return { missed: `it asked for ${refused}, and checks only read` };
    }
    const status = await d.t3.status(first.runId);
    if (status === 'completed') return { answer: await d.t3.output(first.runId), unread };
    if (ENDED.has(status)) {
      const runs = status === 'failed' ? await d.chats.runs(first.thread).catch(() => undefined) : undefined;
      if (networkError(runs?.error) && d.ctx.now() - first.at < OFFLINE_LIMIT_MS) return CUT;
      return { missed: `its turn ended ${status}` };
    }
    const looked = d.ctx.now() - lookedAt;
    lookedAt = d.ctx.now();
    if (!(await d.online()) || (await waitsOn(d, first.thread))) waitedMs += looked;
    else if (d.ctx.now() - first.at - waitedMs > turnCapMs(rows.length)) {
      await d.chats.stop(first.thread).catch(() => undefined);
      return {
        missed: `it ran past ${turnCapMs(rows.length) / MINUTE_MS} minutes and was stopped`,
      };
    }
    await pause(d.stopped, d.pollMs);
  }
}

// One check turn, shared by the running watches (decision 22): the watch whose schedule fired (or whose owner asked
// "check now") and every other running watch due within CHECK_RIDE_MS ride in the same turn of the one shared check chat,
// each told its own window. The answer holds a part for each; each watch's machine takes its part as it did when a watch
// had a chat of its own: its claims move, what broke is added, a connector it couldn't reach holds it.
export async function check(
  d: WatchDeps,
  data: {
    watchId: string;
    checkId?: string | undefined;
    t3Down?: number | undefined;
    now?: boolean | undefined;
  },
  checkpoint: Checkpoint,
): Promise<void> {
  let rows: store.CheckRow[];
  if (data.checkId) {
    // a turn sent before a crash is followed again, whatever its watches are now; a part judged before it stays judged
    const mine = store.runningChecks(d).find((r) => r.id === data.checkId);
    if (!mine) return;
    rows = store.turnOf(d, mine).filter((r) => r.state === 'running');
  } else {
    const lead = must(d, data.watchId);
    if (!checking(lead)) return;
    const began = await beginTurn(d, lead, data, checkpoint);
    if (!began) return;
    rows = began;
  }
  const first = rows[0];
  if (!first) return;
  const came = await awaitCheck(d, rows);
  await settleCheckChat(d, first.thread); // T3 unsettles it for the next turn on its own
  if (came === STOPPED) {
    for (const r of rows) store.patchCheck(d, r.id, { state: 'missed', why: 'the watch was stopped' });
    return;
  }
  if (came === CUT) {
    // neither done nor missed: it runs again, on a new prompt, once the internet is back
    for (const r of rows) d.repo.dropCheck(r.id);
    await checkpoint({ checkId: undefined });
    throw new Later(d.ctx.now() + OFFLINE_LOOK_MS);
  }
  if ('missed' in came) return missAll(d, rows, came.missed);
  const covered = rows.flatMap((r) => {
    const w = store.watchRow(d, r.watchId);
    return w ? [w] : [];
  });
  const parts = partsOf(came.answer, covered.map(refOf));
  // a refused tool is told to the watches that read its connector, or to all when none of them does
  const unreadBy = (w: store.WatchRow) =>
    came.unread.filter((u) => w.plan.reads.includes(u.server) || !covered.some((c) => c.plan.reads.includes(u.server)));
  if (!parts.size) return missAll(d, rows, 'it ended without its answer');
  for (const r of rows) {
    const w = store.watchRow(d, r.watchId);
    const part = w ? parts.get(refOf(w)) : undefined;
    if (!w || watchOver(w.state)) {
      store.patchCheck(d, r.id, { state: 'missed', why: 'the watch was stopped' });
    } else if (!part) {
      store.patchCheck(d, r.id, { state: 'missed', why: 'its part of the answer was missing' });
      await missed(d, w.id, 'its part of the answer was missing');
    } else {
      const unread = [...new Set(unreadBy(w).map((u) => u.words))];
      store.patchCheck(d, r.id, {
        state: 'done',
        output: part,
        why: unread.length ? `it couldn’t read: ${unread.join('; ')}`.slice(0, 500) : '',
      });
      await judged(d, w.id, part, { at: r.at, whole: unread.length === 0 });
    }
  }
}

// The checks of a turn that did not come back, each counted against its own watch.
async function missAll(d: WatchDeps, rows: store.CheckRow[], why: string): Promise<void> {
  for (const r of rows) {
    store.patchCheck(d, r.id, { state: 'missed', why });
    await missed(d, r.watchId, why);
  }
}

// The claims a watch past its first window still waits on: not observable for lack of traffic, none of the others
// still under judgement.
function waitingForTraffic(d: store.Store, w: store.WatchRow): store.ClaimRow[] {
  if (!w.context.releasedAt || d.ctx.now() < w.context.releasedAt + Math.round(w.context.hours * HOUR_MS)) return [];
  const claims = store.claimsOf(d, w.id);
  if (claims.some((c) => c.state === 'watching')) return [];
  return claims.filter((c) => claimWaiting(c.state, c.context));
}

// Ms between a watch's checks: its plan's cadence, slowed once only claims waiting for traffic remain after its window.
export function watchEveryMs(d: store.Store, w: store.WatchRow): number {
  return waitingForTraffic(d, w).length ? LATE_EVERY_MS : checkEveryMs(w.context.releasedAt, d.ctx.now());
}

// Ms until a watch's next check is due: its last attempt (answered or missed) plus its cadence; due now before the first.
function dueIn(d: WatchDeps, w: store.WatchRow): number {
  const last = store.checksOf(d, w.id).at(-1)?.at;
  return last === undefined ? 0 : last + watchEveryMs(d, w) - d.ctx.now();
}

// A turn begun: the watches it covers each have a row of their own, its prompt is asked in the shared chat; those rows,
// or none when the turn didn't start (a usage limit, nothing due, every watch held on a new Allow).
async function beginTurn(
  d: WatchDeps,
  lead: store.WatchRow,
  data: { t3Down?: number | undefined; now?: boolean | undefined },
  checkpoint: Checkpoint,
): Promise<store.CheckRow[] | undefined> {
  const held = await d.pausedUntil();
  if (held && held > d.ctx.now()) {
    await holdWindow(d, lead.id, held); // a usage limit: the next one runs after it
    return undefined;
  }
  if (!(await d.online())) {
    await holdOffline(d, lead.id);
    if (data.now) throw new Later(d.ctx.now() + OFFLINE_LOOK_MS); // the owner's "check now" still runs
    return undefined; // the next scheduled one runs after it
  }
  const now = d.ctx.now();
  // one whose job died mid-way never comes back
  for (const r of store.runningChecks(d)) {
    const size = store.turnOf(d, r).length;
    if (now - r.at > 2 * turnCapMs(size) && !(await waitsOn(d, r.thread))) {
      store.patchCheck(d, r.id, { state: 'missed', why: 'it never came back' });
    }
  }
  await settleOpenChecks(d);
  if (!data.now && dueIn(d, lead) > CHECK_RIDE_MS) return undefined; // an earlier turn covered it
  // the chat is shared: one turn at a time, this one waits for the one running
  if (store.runningChecks(d).length) throw new Later(now + BUSY_WAIT_MS);
  const covered = [lead, ...checkingWatches(d).filter((w) => w.id !== lead.id && dueIn(d, w) <= CHECK_RIDE_MS)];
  const turn = `${lead.id}/${now}`;
  const rows = covered.map((w): store.CheckRow => {
    const from = store.checksOf(d, w.id).findLast((r) => r.state === 'done')?.at ?? w.context.releasedAt;
    const row = {
      id: `${w.id}/${now}`,
      watchId: w.id,
      turn,
      thread: '',
      model: '',
      runId: '',
      from,
      at: now,
      state: 'running' as const,
      why: '',
      output: null,
    };
    // their slots taken before anything is awaited, so a check started alongside this one stops above
    d.repo.addCheck(row);
    return row;
  });
  const asked: store.CheckRow[] = [];
  const watches: store.WatchRow[] = [];
  for (const [i, w] of covered.entries()) {
    const row = rows[i];
    if (!row) continue;
    if (await askAgain(d, w))
      d.repo.dropCheck(row.id); // no check ran for it, so none is missed
    else {
      asked.push(row);
      watches.push(w);
    }
  }
  if (!asked.length) return undefined;
  const chat = await sharedChat(d);
  if ('error' in chat) {
    await whenT3Returns(d, asked, chat.error, data.t3Down, checkpoint);
    await missAll(d, asked, chat.error);
    return undefined;
  }
  for (const r of asked) store.patchCheck(d, r.id, { thread: chat.thread, model: chat.model });
  const items = watches.map((w, i) => ({
    watch: w,
    claims: store.claimsOf(d, w.id),
    from: asked[i]?.from ?? w.context.releasedAt,
    known: knownIssues(d, w.id),
  }));
  const sent = await d.t3.ask(chat.thread, prompts.checkPrompt({ items, to: now }), checkSchema());
  if ('error' in sent) {
    await settleCheckChat(d, chat.thread);
    await whenT3Returns(d, asked, sent.error, data.t3Down, checkpoint);
    await missAll(d, asked, sent.error);
    return undefined;
  }
  for (const r of asked) store.patchCheck(d, r.id, { runId: sent.runId });
  const first = asked[0];
  if (!first) return undefined;
  await checkpoint({ checkId: first.id });
  return store.turnOf(d, { ...first, thread: chat.thread });
}

const KNOWN_MAX = 30;

// What a check is told the watch has already, newest first, with the fix of each that is live.
function knownIssues(d: store.Store, watchId: string): prompts.KnownIssue[] {
  const hits = store.hitsOf(d, watchId);
  return hits
    .filter((h) => !h.claim)
    .sort((a, b) => b.last - a.last)
    .slice(0, KNOWN_MAX)
    .map((h) => {
      const c = store.fixHolder(hits, h).fixContext;
      const liveAt = c?.pr ? fixLiveAt(d, watchId, c.pr.number) : 0;
      return { title: h.title, fix: liveAt ? (c?.pr?.number ?? 0) : 0, liveAt };
    });
}

// T3 has no running server while a deploy restarts it: that is no check that failed, so none is missed.
const T3_DOWN = /No running T3 Code server/i;
export const T3_DOWN_WAIT_MS = MINUTE_MS;
export const T3_DOWN_MAX = 10; // minutes of waiting, after which the check counts as missed

// T3 not running: the turn's checks are dropped and the job goes back to the queue for a minute (up to T3_DOWN_MAX
// times); any other error, or the last wait over, returns for the caller to record the miss.
async function whenT3Returns(
  d: WatchDeps,
  rows: store.CheckRow[],
  error: string,
  tried: number | undefined,
  checkpoint: Checkpoint,
): Promise<void> {
  const n = tried ?? 0;
  if (!T3_DOWN.test(error) || n >= T3_DOWN_MAX) return;
  for (const r of rows) d.repo.dropCheck(r.id);
  await checkpoint({ t3Down: n + 1 });
  throw new Later(d.ctx.now() + T3_DOWN_WAIT_MS);
}

// A running watch whose connector lists a read tool no Allow named (an Allow from before the tools were named, or a tool
// added since) allows it itself while its plan asks for nothing but reads; a plan that still asks for a release call
// is held on a new confirm, which shows them. No check starts meanwhile, so none is missed and counted toward
// MISSED_MAX. True when it asked.
async function askAgain(d: WatchDeps, w: store.WatchRow): Promise<boolean> {
  const tools = await readToolsOf(d, w.plan.reads).catch(() => undefined);
  if (!tools || !w.plan.reads.some((r) => unallowed(store.approvedRead(d, w.repo, r), tools[r] ?? []))) return false;
  store.patchWatch(d, w.id, { plan: { ...w.plan, tools } });
  if (!w.asks.length) {
    allowReads(d, must(d, w.id), tools);
    return false;
  }
  if (!store.moveIf(d, w.id, { type: 'reconfirm' })) return false;
  store.log(d, w.id, 'agentlab', 'asked the owner again: its checks read tools they had not allowed');
  askConfirmOf(d, must(d, w.id));
  await schedule(d, w.id);
  return true;
}

// A check that didn't come back: MISSED_MAX in a row, started since the watch last left needs_you, hold it on the owner.
async function missed(d: WatchDeps, id: string, detail: string): Promise<void> {
  const since = must(d, id).context.resumedAt;
  const last = store
    .checksOf(d, id)
    .filter((r) => r.at > since)
    .slice(-MISSED_MAX);
  if (last.length === MISSED_MAX && last.every((r) => r.state === 'missed')) {
    const why = `the last ${MISSED_MAX} checks didn’t come back: ${detail}`;
    if (store.moveIf(d, id, { type: 'failed', detail: why }))
      store.notify(d, id, 'needs', prompts.say.error(must(d, id)));
  }
  await schedule(d, id);
}

// The links a check gave that may be shown: https on GitHub or on the site of a connector the watch reads.
function links(d: store.Store, w: store.WatchRow, evidence: Evidence[]): Evidence[] {
  const safe = (url: string) => ['', ...w.plan.reads].some((server) => safeLink(d.ctx, server, url) !== '');
  return evidence.filter((e) => safe(e.url)).slice(0, 5);
}

// A check's answer applied: each claim it judged moves (a claim just confirmed is told, one just failing is a hit),
// what broke is a hit (or updates the one it already is), and a connector it couldn't reach holds the watch. `check`:
// when the check began and whether it read everything it was to.
async function judged(
  d: WatchDeps,
  id: string,
  answer: CheckOut,
  check: { at: number; whole: boolean },
): Promise<void> {
  const now = d.ctx.now();
  const w = must(d, id);
  // what a check saw in another environment than production never moves a claim or becomes a hit
  const { out, skipped } = onlyProduction(answer, w.plan.production ?? []);
  const skippedLine = skippedWords(skipped);
  if (skippedLine) store.log(d, id, 'agentlab', skippedLine);
  const fresh: string[] = [];
  for (const v of out.claims) {
    const c = store.claimsOf(d, id).find((x) => x.spec.id === v.id);
    if (!c || !claimChecked(c.state, c.context)) continue;
    // a check that says no data source can ever show it sets the claim aside, once enough checks couldn't tell (it waits
    // for traffic by then): the plan knew how to check it, so one check doesn't overrule that
    const never = v.unseen === 'evidence_gone' || v.unseen === 'not_recorded';
    if (v.verdict === 'unclear' && never && claimWaiting(c.state, c.context)) {
      setAsideUnconfirmable(d, id, c, v.why);
      continue;
    }
    const evidence = links(d, w, v.evidence);
    const state = store.moveClaimRow(d, c, {
      type: 'checked',
      verdict: v.verdict,
      why: v.why,
      evidence,
      at: now,
    });
    if (state === 'confirmed' && c.state !== 'confirmed')
      store.notify(d, id, 'claim', prompts.say.confirmed(must(d, id), c.spec.text), [], { tone: 'good' });
    if (state !== 'failing' || c.state === 'failing') continue;
    // one that fails again after a false alarm is a new issue, triaged again
    const before = hitsOfClaim(d, id, c.spec.id).length;
    const hit = `${id}/claim/${c.spec.id}${before ? `/${before + 1}` : ''}`;
    const added = d.repo.addHit({
      id: hit,
      watchId: id,
      claim: c.spec.id,
      isNew: c.spec.kind === 'feature',
      title: c.spec.text,
      why: v.why,
      evidence,
      first: now,
      last: now,
    });
    if (added) fresh.push(hit);
  }
  for (const b of out.broke) {
    const evidence = links(d, w, b.evidence);
    const key = issueKey(b.title, evidence);
    // still there after its fix went live: a new fact, once for each fix, whatever its title
    const liveAt = b.after_fix ? fixLiveAt(d, id, b.after_fix) : 0;
    const still = liveAt && check.at > liveAt ? `${id}/broke/after/${b.after_fix}` : '';
    const known = store.hitsOf(d, id).find((h) => (still ? h.id === still : sameIssue(h, key, b.title)));
    const hit = known?.id ?? (still || brokeId(id, key || b.title));
    if (known) {
      d.repo.setHit(hit, {
        title: b.title,
        why: b.why,
        evidence: evidence.length ? evidence : known.evidence,
        last: now,
        severe: known.severe || b.severe,
      });
      continue;
    }
    const added = d.repo.addHit({
      id: hit,
      watchId: id,
      isNew: true,
      title: b.title,
      why: b.why,
      severe: b.severe,
      evidence,
      first: now,
      last: now,
    });
    if (added) fresh.push(hit); // a check run alongside the scheduled one may have added it first
  }
  // a connector the check says it couldn't reach is looked at here, never taken on its word
  for (const x of out.blocked) {
    if (!w.plan.reads.includes(x.server) || !signinUsable(await d.signin.check(x.server))) continue;
    try {
      await d.mcp.tools(x.server);
      store.log(d, id, 'agentlab', `a check said it couldn’t reach ${x.server}, but it answers`);
    } catch (error) {
      if (error instanceof McpError && error.kind === 'auth') await d.signin.refused(x.server, error.message);
      else store.log(d, id, 'agentlab', `${x.server} didn’t answer: ${why(error)}`);
    }
  }
  for (const hit of fresh) told(d, id, hit);
  confirmFixes(d, id, out, check);
  if (closeIfSettled(d, id)) await afterMove(d, id);
  else await schedule(d, id);
}

const hitsOfClaim = (d: store.Store, id: string, claim: string) => store.hitsOf(d, id).filter((h) => h.claim === claim);

// A check names what broke by its title: the same title is the same issue, and so is the same error tracker issue (a
// Sentry id such as NODE-API-1DH in the title, or an issue link in the evidence) under any title.
const brokeId = (watchId: string, seed: string) =>
  `${watchId}/broke/${Bun.hash(seed.trim().toLowerCase()).toString(36)}`;

const ISSUE_ID = /\b[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)+-[A-Z0-9]*\d[A-Z0-9]*\b/;
const ISSUE_ID_WHOLE = /^[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-[A-Z0-9]*\d[A-Z0-9]*$/i;

// The tracker issue a title and its evidence name, '' when none.
function issueKey(title: string, evidence: Evidence[]): string {
  const named = ISSUE_ID.exec(title)?.[0];
  if (named) return `id:${named}`;
  for (const e of evidence) {
    const label = ISSUE_ID.exec(e.label)?.[0];
    if (label) return `id:${label}`;
    try {
      const url = new URL(e.url);
      const issue = /^(.*\/issues\/)([^/]+)/.exec(url.pathname);
      if (!issue) continue;
      const [, folder = '', seg = ''] = issue;
      return ISSUE_ID_WHOLE.test(seg) ? `id:${seg.toUpperCase()}` : `${url.host}${folder}${seg}`;
    } catch {
      continue;
    }
  }
  return '';
}

// Whether a hit is the issue a check names: the same tracker issue, or else the same title.
function sameIssue(h: store.HitRow, key: string, title: string): boolean {
  if (h.claim) return false;
  if (key) return issueKey(h.title, h.evidence) === key || h.id === brokeId(h.watchId, key);
  return h.id === brokeId(h.watchId, title) || h.title.trim().toLowerCase() === title.trim().toLowerCase();
}

// A fix in production is confirmed once a check that began after its release no longer sees the issue (a claim's
// verdict working, an issue it no longer reports), and every issue the fix PR covers with it; a check that couldn't read
// everything confirms nothing.
function confirmFixes(d: store.Store, id: string, out: CheckOut, check: { at: number; whole: boolean }): void {
  if (!check.whole || out.blocked.length) return;
  const hits = store.hitsOf(d, id);
  const w = must(d, id);
  const gone = (h: store.HitRow) =>
    h.claim
      ? out.claims.find((v) => v.id === h.claim)?.verdict === 'working'
      : !out.broke.some((b) => sameIssue(h, issueKey(b.title, links(d, w, b.evidence)), b.title));
  for (const hit of hits) {
    const c = hit.fixContext;
    if (hit.fixState !== 'released' || !c?.pr || check.at <= c.releasedAt) continue;
    const { number, url } = c.pr;
    if (out.broke.some((b) => b.after_fix === number)) continue;
    if (!hits.filter((h) => h.id === hit.id || h.fixContext?.coveredBy === hit.id).every(gone)) continue;
    const told = store.hitsOf(d, id).some((h) => h.fixState === 'confirmed' && h.fixContext?.pr?.number === number);
    store.moveFixRow(d, hit.id, { type: 'confirmed' });
    if (told) continue;
    store.log(d, id, 'agentlab', `the issue stopped after ${url} reached production`);
    store.notify(d, id, 'fix', prompts.say.adoptedConfirmed(must(d, id), url), [], { tone: 'good' });
  }
}

// What any chat may show of a hit: the claim's words (the exploration's, from the PR), never a check's title for
// something new (its words come from logs), and its first evidence link (one on GitHub or a read connector's site).
function chatHit(d: store.Store, hit: store.HitRow): prompts.ChatHit {
  const claim = hit.claim ? store.claimsOf(d, hit.watchId).find((c) => c.spec.id === hit.claim)?.spec : undefined;
  const link = hit.evidence[0]?.url ?? '';
  return { claim: claim?.text ?? '', title: '', card: '', link, after: prompts.afterFix(hit.id) };
}

// The hit as the owner's own chat may name it: its title and its Docket issue too.
const ownerHit = (d: store.Store, hit: store.HitRow): prompts.ChatHit => ({
  ...chatHit(d, hit),
  title: hit.title,
  card: store.hitRow(d, hit.id)?.fixContext?.card ?? '',
});

// A notice about a hit, whose words name what broke when it lands in the owner's own chat (`owner`: other words there).
function tellHit(
  d: store.Store,
  hit: store.HitRow,
  kind: NoticeKind,
  say: (h: prompts.ChatHit) => string,
  { buttons, tone, owner }: { buttons?: NoticeButton[]; tone?: NoticeTone; owner?: string | null } = {},
): void {
  store.notify(d, hit.watchId, kind, say(chatHit(d, hit)), buttons, {
    owner: owner ?? say(ownerHit(d, hit)),
    about: prompts.aboutHit(store.hitRow(d, hit.id) ?? hit),
    hit: hit.id,
    ...(tone && { tone }),
  });
}

interface Judged {
  hit: store.HitRow;
  t: Triage['issues'][number];
  fixedBy: number;
}

// One message for the issues a triage found of one cause: the owner's leads with what they must do, else that nothing
// is needed, then what happened. One already fixed by a PR is told as that PR is taken, unless it asks something.
function tellCause(d: WatchDeps, id: string, group: Judged[]): void {
  const [lead, ...rest] = group;
  if (!lead || lead.t.verdict === 'noise') return;
  const w = must(d, id);
  const steps = openStepsOf(d, w).filter((s) => group.some((g) => s.hits.includes(g.hit.id)));
  if (lead.fixedBy && !steps.length) return;
  const { verdict } = lead.t;
  const say = verdict === 'ours' ? prompts.say.ours : prompts.say.notOurs;
  const idle = group.flatMap((g) => (g.t.next?.who === 'nobody' && g.t.next.text ? [g.t.next.text] : []))[0] ?? '';
  const also = rest.map((g) => ownerHit(d, g.hit));
  const about = { steps, idle, happened: lead.t.happened, also, verdict, fixedBy: lead.fixedBy };
  const owner = prompts.ownerWords(w, ownerHit(d, lead.hit), about, d.ctx.now());
  const others = rest.map((g) => chatHit(d, g.hit));
  tellHit(d, lead.hit, 'hit', (h) => say(w, h, h.title ? also : others), { owner, buttons: decideButtons(steps) });
}

// A host's registrable domain on the public suffix list ("logs.example.co.uk" -> "example.co.uk"), '' when it has none
// (an IP address, a bare suffix like "github.io" or "co.uk").
function domainOf(host: string): string {
  return getDomain(host, { allowPrivateDomains: true }) ?? '';
}

export function safeLink(ctx: Ctx, server: string, link: string): string {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  if (url.hostname === 'github.com') return url.toString();
  let own = '';
  try {
    own = domainOf(new URL(connectors.load(ctx)[server]?.url ?? '').hostname);
  } catch {
    own = '';
  }
  return own !== '' && domainOf(url.hostname) === own ? url.toString() : '';
}

const TRIAGES = new Set<WatchState>(['watching', 'hit', 'fixing']);

// A new signature, or a claim that failed: a severe one is told at once. A claim's failure is told after its triage,
// unless nothing triages it now (held, rolled back). It waits for a wake (wakeForQueued), whatever the watch does.
function told(d: WatchDeps, watchId: string, id: string): void {
  const hit = store.hitRow(d, id);
  if (!hit) return;
  const w = must(d, watchId);
  if (hit.severe) tellHit(d, hit, 'severe', (h) => prompts.say.severe(w, h));
  else if (!TRIAGES.has(w.state) || w.context.rollbackAt) tellUnheard(d, w, [hit]);
}

// The claims' failures among these that nobody was told yet, said plainly (a severe one was).
function tellUnheard(d: store.Store, w: store.WatchRow, hits: store.HitRow[]): void {
  for (const hit of hits) if (hit.claim && !hit.severe) tellHit(d, hit, 'claim', (h) => prompts.say.reported(w, h));
}

// The issues that came while the watch could not look (a triage ran, it was held or rolled back): once it is watching
// or has a fix in flight, one wake takes up to MAX_ISSUES of them together, and the rest wait for the next wake.
async function wakeForQueued(d: WatchDeps, id: string): Promise<void> {
  const queued = store.queuedHits(d, id);
  if (!queued.length || store.moveIf(d, id, { type: 'hit' }) !== 'hit') return;
  for (const taken of queued.slice(0, MAX_ISSUES)) store.startFix(d, taken.id);
  await d.jobs.add('watch-wake', { watchId: id }, wakeJob(must(d, id)));
}

// One wake job per wake the watch has used.
const wakeJob = (w: store.WatchRow) => ({ id: `wake-${w.id}-${w.context.wakes}` });

// --- a wake: triage, then the fix ------------------------------------------------------------------------------------

// A wake looks at every issue the watch took for it at once: one turn in the watch's chat, one verdict for each.
export function wake(d: WatchDeps, data: { watchId: string } & StepData, checkpoint: Checkpoint): Promise<void> {
  return aloneInChat(d, data.watchId, () => triageIssues(d, data, checkpoint));
}

async function triageIssues(d: WatchDeps, data: { watchId: string } & StepData, checkpoint: Checkpoint): Promise<void> {
  const w = must(d, data.watchId);
  const hits = store.triageHits(d, w.id);
  // told plainly once while its triage can't run, so a failure never goes unheard
  const unheard = async () => {
    if (data.told) return;
    tellUnheard(d, w, hits);
    await checkpoint({ told: true });
  };
  if (w.state === 'needs_you' && hits.length) await unheard();
  if (w.state !== 'hit' || !hits.length) return;
  const file = join(folder(d, w.id), `triage-${w.context.wakes}.json`);
  let thread = w.thread;
  let sinceMs = data.sinceMs ?? d.ctx.now();
  if (!data.sent) {
    const held = await d.pausedUntil();
    if (held && held > d.ctx.now()) {
      await unheard();
      await limitLater(d, w.id, held);
    }
    const claims = store.claimsOf(d, w.id);
    const issues = hits.map((hit) => ({
      hit,
      claim: claims.find((c) => c.spec.id === hit.claim)?.spec ?? null,
    }));
    const on = await liveChat(d, w.id);
    const prompt = stepMessage(d, on, {
      ...prompts.wakeStep(on, issues),
      handover: file,
      brief: (handover) => prompts.wakePrompt({ watch: on, issues, handover }),
    });
    const sent = await tellStandard(d, on, prompt);
    if ('error' in sent) throw new Error(`Could not wake the watch's chat: ${sent.error}`);
    thread = sent.thread;
    sinceMs = d.ctx.now();
    for (const hit of hits) d.repo.setHit(hit.id, { models: { ...hit.models, triage: sent.model } });
    await checkpoint({ sent: true, sinceMs });
  }
  const got = await awaitFile(d, thread, file, {
    watchId: w.id,
    sinceMs,
    capMs: CAPS.wakeMs,
    reminded: Boolean(data.reminded),
    retried: Boolean(data.retried),
    backMs: data.backMs,
    checkpoint,
    what: 'your triage',
  });
  if (got === STOPPED) return;
  const parsed = Triage.safeParse(got);
  const said = new Map<string, Triage['issues'][number]>();
  for (const issue of parsed.success ? parsed.data.issues : []) said.set(issue.ref, issue);
  const refs = new Set(hits.map(prompts.issueRef));
  // each ref once, and only the ones it was given
  const valid = parsed.success && said.size === parsed.data.issues.length && [...said.keys()].every((r) => refs.has(r));
  if (!valid) {
    await triageFailed(
      d,
      w.id,
      got === 'late'
        ? 'triage ran past 10 minutes'
        : got instanceof Missing
          ? `no triage handed over: ${got.why}`
          : 'the triage did not match the issues',
    );
    await schedule(d, w.id);
    return;
  }
  const verdicts = hits.flatMap((hit) => {
    const t = said.get(prompts.issueRef(hit));
    return t ? [{ hit, t }] : [];
  });
  for (const hit of hits.filter((h) => !verdicts.some((v) => v.hit.id === h.id))) {
    store.moveFixRow(d, hit.id, { type: 'failed', why: 'the triage gave no verdict for it' });
    tellNotLooked(d, hit);
  }
  // the fix a problem outlived is never named as its fix
  const fixOf = ({ hit, t }: (typeof verdicts)[number]) =>
    t.fixed_by && t.fixed_by !== prompts.afterFix(hit.id) ? t.fixed_by : 0;
  const ours = verdicts.filter((v) => v.t.verdict === 'ours');
  const lead = ours.find((v) => !fixOf(v))?.hit; // the most severe with no fix yet: its fix PR covers the others like it
  // each next step as it may be kept: a command only when the PR or the repository writes it
  const check = commandCheck(d, w);
  const written = commandsOf(w.context.steps);
  const asked = new Map<string, { next: NextStep; why: string }>();
  for (const { hit, t } of verdicts) {
    if (!t.next) continue;
    if (t.next.who !== 'you') asked.set(hit.id, { next: { ...t.next, command: '' }, why: '' });
    else {
      const { step, unwritten } = await vetted(t.next, written, check);
      asked.set(hit.id, { next: step, why: unwritten ? UNWRITTEN : '' });
    }
  }
  const state = store.move(d, w.id, {
    type: 'triaged',
    open: ours.length > 0 || store.fixesOpen(d, w.id),
  });
  // the issues of one cause are one message: what the one fix covers, and what one Docket issue was filed for
  const judged = verdicts.map((v): Judged => ({ ...v, fixedBy: fixOf(v) }));
  const causes = new Map<string, Judged[]>();
  for (const one of judged) {
    const { hit, t, fixedBy } = one;
    const { summary, body, happened } = t;
    const { next = null, why: unwritten = '' } = asked.get(hit.id) ?? {};
    const card = t.verdict === 'not_ours' ? issueLink(d.ctx, t.issue) : '';
    const cause = t.verdict === 'ours' ? (fixedBy ? `fixed/${fixedBy}` : 'ours') : card || hit.id;
    causes.set(cause, [...(causes.get(cause) ?? []), one]);
    if (t.verdict !== 'noise' && next) store.patchSteps(d, w.id, (steps) => withAsked(steps, hit.id, next, unwritten));
    if (t.verdict === 'ours' && !fixedBy && lead && hit.id !== lead.id) {
      store.moveFixRow(d, hit.id, { type: 'covered', by: lead.id, summary, body, happened, next });
      continue;
    }
    store.moveFixRow(d, hit.id, {
      type: 'verdict',
      verdict: t.verdict,
      summary,
      card,
      body,
      fixedBy,
      happened,
      next,
    });
    if (t.verdict === 'noise') {
      store.log(d, w.id, 'triage', `${hit.title}: noise. ${t.summary}`.slice(0, 300));
      const claim = store.claimsOf(d, w.id).find((c) => hit.claim && c.spec.id === hit.claim);
      if (claim?.state === 'failing') {
        store.moveClaimRow(d, claim, { type: 'cleared', why: t.summary });
        store.notify(d, w.id, 'claim', prompts.say.falseAlarm(w, claim.spec.text), [], { tone: 'wait' });
      }
    } else if (t.verdict === 'not_ours') {
      store.log(d, w.id, 'triage', `${hit.title}: not this PR${card && `, filed as ${t.issue}`}`.slice(0, 300));
    }
  }
  for (const group of causes.values()) tellCause(d, w.id, group);
  // held on the owner meanwhile: its fix job is added once they answer
  if (state === 'fixing')
    for (const { hit, t, fixedBy } of judged)
      if (t.verdict === 'ours' && (fixedBy || !lead || hit.id === lead.id))
        await d.jobs.add('watch-fix', { watchId: w.id, hitId: hit.id }, { id: `fix-${safeId(hit.id)}` });
  await schedule(d, w.id);
}

// A problem no triage looked into: a claim's failure is reported; anything else a check saw nobody verified, so only the
// owner hears it (a severe one was told at once), in words that say so.
function tellNotLooked(d: store.Store, hit: store.HitRow): void {
  const w = must(d, hit.watchId);
  if (hit.claim || hit.severe) {
    tellHit(d, hit, 'hit', (h) => prompts.say.reported(w, h));
    return;
  }
  store.notify(d, w.id, 'hit', prompts.say.notLooked(w, chatHit(d, hit)), [], {
    owner: prompts.say.notLooked(w, ownerHit(d, hit)),
    about: prompts.aboutHit(store.hitRow(d, hit.id) ?? hit),
    hit: hit.id,
    tone: 'look',
    ownerOnly: true,
  });
}

// A triage that did not come back. A new problem that isn't severe gets one more wake before anyone hears of it; the
// rest, and one that had its second try, are told with no model, and the watch goes on.
async function triageFailed(d: WatchDeps, watchId: string, detail: string): Promise<void> {
  const hits = store.triageHits(d, watchId);
  const again = new Set(hits.filter((h) => !h.claim && !h.severe && !h.fixContext?.retriaged));
  for (const hit of hits.filter((h) => !again.has(h))) store.moveFixRow(d, hit.id, { type: 'failed', why: detail });
  store.moveIf(d, watchId, { type: 'triaged', open: store.fixesOpen(d, watchId) });
  const retried = again.size > 0 && store.moveIf(d, watchId, { type: 'hit' }) === 'hit';
  if (retried) {
    for (const hit of again) store.patchFix(d, hit.id, { retriaged: true });
    store.log(d, watchId, 'agentlab', `${detail}: trying once more`.slice(0, 300));
    await d.jobs.add('watch-wake', { watchId }, { ...wakeJob(must(d, watchId)), delayMs: RETRY_AFTER_MS });
  } else {
    for (const hit of again) store.moveFixRow(d, hit.id, { type: 'failed', why: detail });
  }
  for (const hit of hits) if (!(retried && again.has(hit))) tellNotLooked(d, hit);
}

function fixFailed(d: store.Store, w: store.WatchRow, hitId: string, detail: string): void {
  const hit = store.hitRow(d, hitId);
  if (hit && store.fixCan(hit, { type: 'failed', why: detail }))
    store.moveFixRow(d, hitId, { type: 'failed', why: detail });
  store.fixOver(d, w.id);
  if (hit) tellHit(d, hit, 'fix', (h) => prompts.say.fixFailed(w, h), { tone: 'warn' });
  else store.notify(d, w.id, 'fix', prompts.say.fixFailed(w, null), [], { tone: 'warn' });
}

// The owner's GitHub login, as the agent's own sign-in shows it.
const logins = new WeakMap<Gh, string>();
async function ownerLogin(gh: Gh): Promise<string> {
  const known = logins.get(gh);
  if (known) return known;
  const r = await gh(['api', 'user', '--jq', '.login']);
  const login = r.code ? '' : r.out.trim();
  if (login) logins.set(gh, login);
  return login;
}

// A pull request that already fixes the issue (decision 18): in the watched repository, open and ready to merge, whoever's
// it is; one already merged is the best case, followed to production (`mergedBy` says by whom). Else why it can't be the
// fix.
export async function fixRefused(
  d: WatchDeps,
  w: store.WatchRow,
  pr: { repo: string; number: number },
  hit?: store.HitRow,
): Promise<{ why: string } | { head: string; adopted: Adopted; mergedBy?: string }> {
  if (pr.repo !== w.repo) return { why: `the fix is in ${pr.repo}, not ${w.repo}` };
  if (hit && pr.number === prompts.afterFix(hit.id))
    return { why: `#${pr.number} is live and this still happens after it` };
  if (pr.number === w.number) return { why: `#${pr.number} is the PR being watched` };
  const info = await prInfo(d.gh, pr.repo, pr.number).catch(() => undefined);
  if (!info) return { why: `GitHub did not show ${pr.repo}#${pr.number}` };
  if (!info.head) return { why: `GitHub showed no head commit for #${pr.number}` }; // a merge is always pinned to one
  const adopted = { by: info.author, title: info.title };
  if (info.state === 'MERGED') return { head: info.head, adopted, mergedBy: info.mergedBy || 'someone' };
  if (info.state === 'CLOSED') return { why: `#${pr.number} was closed without merging` };
  if (info.draft) return { why: `#${pr.number} is still a draft, so it can’t be merged yet` };
  return { head: info.head, adopted };
}

type FixCheck = Awaited<ReturnType<typeof fixRefused>>;
interface NamedPr {
  repo: string;
  number: number;
}

// The PR that already fixes the issue becomes the hit's fix, and the owner hears of it.
async function takeFix(
  d: WatchDeps,
  w: store.WatchRow,
  hit: store.HitRow,
  named: NamedPr,
  { head, adopted, mergedBy }: Exclude<FixCheck, { why: string }>,
): Promise<void> {
  const pr = { ...named, url: prLink(named) };
  const held = holderOf(d, w.id, named.number, hit.id);
  if (held) {
    const { summary = '', body = '' } = hit.fixContext ?? {};
    store.moveFixRow(d, hit.id, { type: 'covered', by: held.id, summary, body });
    store.fixOver(d, w.id);
    store.log(d, w.id, 'agentlab', `"${hit.title}" is covered by #${pr.number}, followed already`.slice(0, 300));
    return;
  }
  if (mergedBy) {
    store.moveFixRow(d, hit.id, { type: 'adopted_merged', pr, sha: head, mergedBy, ...adopted });
    store.fixOver(d, w.id);
    const what = `adopted ${adopted.by}'s fix #${pr.number}, already merged: following it to production`;
    store.log(d, w.id, 'the agent', what);
    tellHit(d, hit, 'fix', (h) => prompts.say.adoptedMerged(w, h, adopted.by, pr.url));
    return;
  }
  store.moveFixRow(d, hit.id, { type: 'adopted', pr, sha: head, ...adopted });
  store.log(d, w.id, 'the agent', `adopted ${adopted.by}'s fix ${pr.url}`);
  tellHit(d, hit, 'fix', (h) => prompts.say.adopting(w, h, adopted.by, pr.url));
  await d.jobs.add('watch-fix', { watchId: w.id, hitId: hit.id }, headJob(hit.id, head)); // its review
}

// The PR triage says already fixes the issue is taken, with no run and no card; false when there is none, or it can't be
// the fix: a run makes one then.
async function takeFixed(d: WatchDeps, w: store.WatchRow, hit: store.HitRow): Promise<boolean> {
  const number = hit.fixContext?.fixedBy;
  if (!number) return false;
  const named = { repo: w.repo, number };
  const checked = await fixRefused(d, w, named, hit);
  if ('why' in checked) {
    store.log(d, w.id, 'agentlab', `#${number} can't be the fix of "${hit.title}": ${checked.why}`.slice(0, 300));
    tellHit(d, hit, 'hit', (h) => prompts.say.ours(w, h));
    return false;
  }
  await takeFix(d, w, hit, named, checked);
  return true;
}

// The run that makes a hit's fix: one for each, so a step done again starts nothing twice.
const runOf = (hitId: string) => `fix-${safeId(hitId).slice(0, 60)}-${Bun.hash(hitId).toString(36)}`;

// A fix's step: its run started, or, for a PR no run made (a colleague's), its review.
export async function fix(
  d: WatchDeps,
  data: { watchId: string; hitId: string } & StepData,
  checkpoint: Checkpoint,
): Promise<void> {
  const w = must(d, data.watchId);
  const hit = store.hitRow(d, data.hitId);
  if (!hit?.fixState || !GOES_ON.has(w.state)) return;
  if (hit.fixState !== 'drafting' && hit.fixState !== 'pr_open') return;
  if (hit.fixState === 'pr_open' && !hit.fixContext?.run) {
    await aloneInChat(d, w.id, () => reviewPr(d, w, hit, data, checkpoint));
    return;
  }
  if (!hit.fixContext?.run) {
    if (fromBefore(d, hit, data) && (await aloneInChat(d, w.id, () => takeOld(d, w, hit, data)))) return;
    if (await takeFixed(d, w, hit)) return;
    await startRun(d, w, hit);
  }
  await lookAgain(d, hit);
}

// --- rows from before runs made the fixes -----------------------------------------------------------------------------

// Then a `drafting` hit's fix was sent to the watch's own chat, which wrote the PR it opened into this file.
const oldFile = (d: store.Store, hit: store.HitRow) =>
  join(folder(d, hit.watchId), `fix-${Bun.hash(hit.id).toString(36)}.json`);
const fromBefore = (d: WatchDeps, hit: store.HitRow, data: StepData) =>
  Boolean(data.sent) || d.files.exists(oldFile(d, hit));
const OldHandover = z.union([
  z.object({ pr: z.object({ repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), number: z.number().int().positive() }) }),
  z.object({ adopt: z.number().int().positive() }),
]);

// That chat finishes its turn, and the PR it handed over is this hit's fix. False: it handed none over.
async function takeOld(d: WatchDeps, w: store.WatchRow, hit: store.HitRow, data: StepData): Promise<boolean> {
  if (w.thread) {
    const busy = await helpersOf(d, w.thread);
    if (await d.chats.running(w.thread)) busy.push(w.thread);
    if (!busy.length && (await stillChanging(d, w.thread))) throw new Later(d.ctx.now() + BUSY_WAIT_MS);
    if (busy.length) {
      if (d.ctx.now() - (data.sinceMs ?? d.ctx.now()) < CAPS.oldFixMs) throw new Later(d.ctx.now() + BUSY_WAIT_MS);
      for (const chat of busy) await d.chats.stop(chat).catch(() => undefined);
    }
  }
  const file = oldFile(d, hit);
  const parsed = OldHandover.safeParse(d.files.exists(file) ? readJsonLoose(file) : undefined);
  if (!parsed.success) return false;
  const refuse = (why: string) => {
    fixFailed(d, w, hit.id, `the hand-over named a PR it may not use: ${why}`);
    return true;
  };
  if ('adopt' in parsed.data) {
    const named = { repo: w.repo, number: parsed.data.adopt };
    const checked = await fixRefused(d, w, named, hit);
    if ('why' in checked) return refuse(checked.why);
    await takeFix(d, w, hit, named, checked);
    return true;
  }
  const { pr } = parsed.data;
  const info = await prInfo(d.gh, pr.repo, pr.number).catch(() => undefined);
  const login = await ownerLogin(d.gh);
  if (!info?.head || !login) throw new Error(`GitHub did not show ${pr.repo}#${pr.number}`);
  const wrong = notItsPr(w, pr, info, login);
  if (wrong) return refuse(wrong);
  if (info.state === 'CLOSED') return refuse(`#${pr.number} was closed without merging`);
  const adopted = { by: info.author, title: info.title };
  if (info.state === 'MERGED') {
    await takeFix(d, w, hit, pr, { head: info.head, adopted, mergedBy: info.mergedBy || 'someone' });
    return true;
  }
  const url = prLink(pr);
  store.moveFixRow(d, hit.id, { type: 'pr_opened', pr: { repo: pr.repo, number: pr.number, url }, sha: info.head });
  store.log(d, w.id, 'the agent', `opened the fix ${url}`);
  tellHit(d, hit, 'fix', (h) => prompts.say.drafted(w, h, url));
  await d.jobs.add('watch-fix', { watchId: w.id, hitId: hit.id }, headJob(hit.id, info.head)); // its review
  return true;
}

async function startRun(d: WatchDeps, w: store.WatchRow, hit: store.HitRow): Promise<void> {
  const held = await d.pausedUntil();
  if (held && held > d.ctx.now()) await limitLater(d, w.id, held);
  const summary = hit.fixContext?.summary ?? '';
  const also = store
    .hitsOf(d, w.id)
    .filter((h) => h.fixContext?.coveredBy === hit.id)
    .map((h) => ({
      title: h.title,
      summary: h.fixContext?.summary ?? '',
      text: prompts.issueText(h),
      url: h.evidence[0]?.url ?? '',
    }));
  const id = runOf(hit.id);
  const url = hubOf(d.ctx, w.id);
  const about = { watch: w, hit, summary, also };
  await d.runs.start({
    id,
    number: w.number,
    repo: w.repo,
    title: hit.title.slice(0, 200),
    body: prompts.fixIssue({ ...about, url }).slice(0, 20_000), // the longest Docket files
    task: prompts.fixTask(about),
    url,
  });
  store.patchFix(d, hit.id, { run: id });
  store.log(d, w.id, 'agentlab', `started the fix of "${hit.title}"`.slice(0, 300));
}

// The next look at a fix's run is a delayed job of its own, its id from the minute it is made in.
async function lookAgain(d: WatchDeps, hit: store.HitRow): Promise<void> {
  const id = `review-${safeId(hit.id)}-${Math.floor(d.ctx.now() / MINUTE_MS)}`;
  await d.jobs.add('watch-review', { watchId: hit.watchId, hitId: hit.id }, { id, delayMs: REVIEW_POLL_MS });
}

// The fixes whose merge has begun: nothing is left for a run to do.
const PAST_MERGE: ReadonlySet<string> = new Set(['merging', 'merge_running', 'merged', 'released', 'confirmed']);

// The owner resumed a fix's run on its card, which hands it back to the agent: the fix is the watch's again, which
// reopens for it when it was over. A run no fix can take goes on as the owner's own. Safe to hear twice (the start sent
// again after a crash), and repairs a fix left without its job.
export async function fixResumed(d: WatchDeps, runId: string): Promise<void> {
  const hit = store.hitOfRun(d, runId);
  const w = hit && store.watchRow(d, hit.watchId);
  if (!hit?.fixState || !w) {
    await d.runs.letGo(runId, '');
    return;
  }
  // a run waiting at its merge was not stopped: this is only its start sent again
  const going = hit.fixState === 'drafting' || hit.fixState === 'pr_open';
  if (!going && (await d.runs.look(runId))?.stage === 'merge_ok') return;
  if (PAST_MERGE.has(hit.fixState)) {
    const merging = hit.fixState === 'merging' || hit.fixState === 'merge_running';
    await d.runs.stop(runId, `the watch, as its fix ${merging ? 'is being merged' : 'is merged already'}`);
    return;
  }
  if (store.fixCan(hit, { type: 'resumed' })) {
    if (watchOver(w.state)) {
      // what a done watch told stays what it is compared with when it closes again
      if (w.state === 'done' && w.summary)
        store.patchWatch(d, w.id, { summary: prompts.summaryText(summaryFacts(d, w)) });
      if (!store.moveIf(d, w.id, { type: 'reopen', at: d.ctx.now() })) {
        await d.runs.letGo(runId, '');
        return;
      }
    } else store.moveIf(d, w.id, { type: 'fix_late' });
    store.moveFixRow(d, hit.id, { type: 'resumed' });
    store.log(d, w.id, 'the owner', `resumed the fix of "${hit.title}"`.slice(0, 300));
  }
  const state = store.hitRow(d, hit.id)?.fixState;
  if (state !== 'drafting' && state !== 'pr_open') {
    await d.runs.letGo(runId, '');
    return;
  }
  await d.runs.follow(runId);
  await d.jobs.add('watch-fix', { watchId: w.id, hitId: hit.id }, { id: `fix-${safeId(hit.id)}`, fresh: true });
  await schedule(d, w.id);
}

// A look at the run that makes a fix, once a minute until the fix is offered to the owner or over: its chats and its PR
// are taken as they appear, and what it asks is decided by the watch's chat.
export async function followRun(
  d: WatchDeps,
  data: { watchId: string; hitId: string } & StepData,
  checkpoint: Checkpoint,
): Promise<void> {
  const w = store.watchRow(d, data.watchId);
  let hit = store.hitRow(d, data.hitId);
  if (!w || watchOver(w.state)) return;
  if (!hit || (hit.fixState !== 'drafting' && hit.fixState !== 'pr_open')) return;
  if (!GOES_ON.has(w.state)) {
    await lookAgain(d, hit); // held on its owner: followed again once they answer
    return;
  }
  const run = hit.fixContext?.run;
  if (!run) {
    await d.jobs.add('watch-fix', { watchId: w.id, hitId: hit.id }, { id: `fix-${safeId(hit.id)}`, fresh: true });
    return;
  }
  const look = await d.runs.look(run);
  if (!look) {
    fixFailed(d, w, hit.id, 'its run is gone');
    return;
  }
  await takeChats(d, hit, look);
  const { asked } = hit.fixContext ?? {};
  if (asked && look.ask?.id !== asked) store.patchFix(d, hit.id, { asked: '', question: '' }); // answered on its card
  if (hit.fixState === 'drafting' && look.pr) {
    if (!(await takePr(d, w, hit, run, look.pr))) return;
    hit = store.hitRow(d, hit.id) ?? hit;
  }
  if (await onward(d, w, hit, look, data, checkpoint)) await lookAgain(d, hit);
}

// The run's chats, put with the watch's own and kept for its record.
async function takeChats(d: WatchDeps, hit: store.HitRow, look: RunLook): Promise<void> {
  const known = hit.fixContext?.chats ?? [];
  const fresh = look.chats.filter((c) => !known.includes(c));
  if (!fresh.length && hit.fixContext?.card === look.card) return;
  for (const chat of fresh) await groupChat(d, chat);
  store.patchFix(d, hit.id, { chats: look.chats, card: look.card });
  const lead = look.chats[0];
  if (lead && !hit.models.fix) d.repo.setHit(hit.id, { models: { ...hit.models, fix: await d.t3.model(lead) } });
}

// Why a PR is not the watch's own fix ('' : it is): in its repository, the owner's, opened since the watch started.
function notItsPr(w: store.WatchRow, pr: NamedPr, info: PrInfo, login: string): string {
  if (pr.repo !== w.repo) return `the fix is in ${pr.repo}, not ${w.repo}`;
  if (pr.number === w.number) return `#${pr.number} is the PR being watched`;
  if (info.author !== login) return `#${pr.number} is not the owner’s PR`;
  return info.openedAt > 0 && info.openedAt < w.created ? `#${pr.number} was opened before this watch started` : '';
}

// The PR the run opened becomes the hit's fix, unless it is not one the watch may offer; false when that ended the fix.
async function takePr(d: WatchDeps, w: store.WatchRow, hit: store.HitRow, run: string, pr: NamedPr): Promise<boolean> {
  const info = await prInfo(d.gh, pr.repo, pr.number).catch(() => undefined);
  const login = await ownerLogin(d.gh);
  if (!info?.head || !login) return true; // GitHub did not answer: the next look asks again
  const wrong = notItsPr(w, pr, info, login);
  if (wrong) {
    await d.runs.stop(run, 'the watch');
    fixFailed(d, w, hit.id, `its run named a PR it may not use: ${wrong}`);
    return false;
  }
  const url = prLink(pr);
  store.moveFixRow(d, hit.id, { type: 'pr_opened', pr: { repo: pr.repo, number: pr.number, url }, sha: info.head });
  store.log(d, w.id, 'the agent', `opened the fix ${url}`);
  tellHit(d, hit, 'fix', (h) => prompts.say.drafted(w, h, url));
  return true;
}

// What the run's stage means for the fix; true while it is to be looked at again.
async function onward(
  d: WatchDeps,
  w: store.WatchRow,
  hit: store.HitRow,
  look: RunLook,
  data: StepData,
  checkpoint: Checkpoint,
): Promise<boolean> {
  switch (look.stage) {
    case 'finishing': // its pull request is merged
    case 'merged':
      if (!store.fixCan(hit, { type: 'merged' })) return true; // its PR is not taken yet
      store.moveFixRow(d, hit.id, { type: 'merged' });
      store.fixOver(d, w.id);
      store.log(d, w.id, 'the owner', `merged the fix ${hit.fixContext?.pr?.url ?? ''} on GitHub`);
      return false;
    case 'failed':
      fixFailed(d, w, hit.id, look.ended || 'its run failed');
      return false;
    case 'stopping':
    case 'done': // a followed run always ends in a pull request, so never this
    case 'stopped': // by the owner, on its card: they know
      dropFix(d, w, hit, look.ended || 'its run was stopped');
      return false;
    case 'merge_ok':
      // while its checks wait for a person it is not offered: it is looked at again until they pass
      return look.waiting || !(await ready(d, w, hit, look));
    case 'queued':
    case 'planning':
    case 'plan_ok':
    case 'working':
    case 'blocked':
    case 'pr_open':
    case 'reviewing':
    case 'fixing':
    case 'merging':
      if (look.ask?.kind === 'stalled') return unstick(d, w, hit, look, look.ask);
      if (look.ask?.kind === 'plan' || look.ask?.kind === 'question')
        return decide(d, w, hit, { id: look.ask.id, kind: look.ask.kind, text: look.ask.text }, data, checkpoint);
      return true;
  }
}

// Reviewed with nothing left open and CI not failing: offered to the owner at the commit the review saw. False when the
// PR has a newer one: the run has it reviewed first.
async function ready(d: WatchDeps, w: store.WatchRow, hit: store.HitRow, look: RunLook): Promise<boolean> {
  const pr = hit.fixContext?.pr;
  if (hit.fixState !== 'pr_open' || !pr) return false;
  const info = await prInfo(d.gh, pr.repo, pr.number).catch(() => undefined);
  if (info?.state === 'CLOSED') {
    const why = `#${pr.number} was closed on GitHub without merging`;
    await d.runs.stop(hit.fixContext?.run ?? '', 'the watch', `${why}, so this fix is dropped.`);
    dropFix(d, w, hit, why);
    return true;
  }
  if (info?.state !== 'OPEN' || !info.head) return false; // merged: the run's own look says so
  if (look.review.head !== info.head) return false; // only the commit its review saw is offered
  store.moveFixRow(d, hit.id, { type: 'reviewed', verdict: 'approve', url: look.review.url, sha: info.head });
  store.patchFix(d, hit.id, { ci: look.ci === 'passing' });
  offer(d, w.id, hit.id);
  return true;
}

// The fix ends with nothing to tell but on the hub.
function dropFix(d: store.Store, w: store.WatchRow, hit: store.HitRow, why: string): void {
  store.moveFixRow(d, hit.id, { type: 'failed', why });
  store.fixOver(d, w.id);
  store.log(d, w.id, 'agentlab', `dropped the fix of "${hit.title}": ${why}`.slice(0, 300));
}

// A run whose chat is stuck is told to go on, NUDGES times. One the owner stopped is theirs: the card asks them.
async function unstick(
  d: WatchDeps,
  w: store.WatchRow,
  hit: store.HitRow,
  look: RunLook,
  ask: NonNullable<RunLook['ask']>,
): Promise<boolean> {
  const c = hit.fixContext;
  if (!c) return false;
  if (look.hold === 'owner') {
    if (c.asked !== ask.id) await d.runs.passOn(c.run, ask.text);
    store.patchFix(d, hit.id, { asked: ask.id });
    return true;
  }
  if (look.hold === 'gone' || c.nudges >= NUDGES) {
    await d.runs.stop(c.run, 'the watch');
    fixFailed(d, w, hit.id, ask.text);
    return false;
  }
  await d.runs.answer(c.run, 'stalled', true);
  store.patchFix(d, hit.id, { nudges: c.nudges + 1 });
  return true;
}

const NO_CHAT = Symbol('no chat takes the question');

// The run's question put to the watch's chat, or to a new one when that is gone. False: no chat takes it, so it is the
// owner's. T3 down or restarting throws, and the job waits.
async function askChat(d: WatchDeps, id: string, about: Parameters<typeof askMessage>[2]): Promise<boolean> {
  try {
    const w = await liveChat(d, id);
    const told = await tellStandard(d, w, askMessage(d, w, about));
    if ('error' in told) throw new Error(told.error);
    return true;
  } catch (error) {
    const said = errorText(error);
    if (error instanceof Later || T3_DOWN.test(said) || saysUnreachable(said)) throw error;
    store.log(d, id, 'agentlab', `no chat took the fix’s question, so it is yours: ${why(error)}`.slice(0, 300));
    return false;
  }
}

// The run waits for an answer (its plan, a question): the watch's chat decides it, and the owner is asked only what it
// passes on. The owner answers on the card, or in the watch's chat, which then writes the decision again.
async function decide(
  d: WatchDeps,
  w: store.WatchRow,
  hit: store.HitRow,
  ask: { id: string; kind: 'plan' | 'question'; text: string },
  data: StepData,
  checkpoint: Checkpoint,
): Promise<boolean> {
  const file = join(folder(d, w.id), `ask-${Bun.hash(`${hit.id}/${ask.id}`).toString(36)}.json`);
  if (hit.fixContext?.asked === ask.id) {
    const answered = FixDecision.safeParse(d.files.exists(file) ? readJsonLoose(file) : undefined);
    if (!answered.success || 'owner' in answered.data) return true;
    return carryOut(d, w, hit, ask, answered.data);
  }
  const got = await aloneInChat(d, w.id, async () => {
    let sinceMs = data.sinceMs ?? d.ctx.now();
    if (!data.sent) {
      const held = await d.pausedUntil();
      if (held && held > d.ctx.now()) await limitLater(d, w.id, held);
      const about = { title: hit.title, kind: ask.kind, text: ask.text, handover: file };
      if (!(await askChat(d, w.id, about))) return NO_CHAT;
      sinceMs = d.ctx.now();
      await checkpoint({ sent: true, sinceMs });
    }
    return awaitFile(d, must(d, w.id).thread, file, {
      watchId: w.id,
      sinceMs,
      capMs: CAPS.wakeMs,
      reminded: Boolean(data.reminded),
      retried: Boolean(data.retried),
      backMs: data.backMs,
      checkpoint,
      what: 'your decision on the fix',
    });
  });
  if (got === STOPPED) return false;
  if (got === NO_CHAT) return carryOut(d, w, hit, ask, { owner: ask.text });
  const parsed = FixDecision.safeParse(got);
  // no decision came: a plan goes on (its PR is reviewed anyway), a question goes to the owner
  const said: FixDecision = parsed.success ? parsed.data : ask.kind === 'plan' ? { ok: true } : { owner: ask.text };
  return carryOut(d, w, store.hitRow(d, hit.id) ?? hit, ask, said);
}

// The decision carried out; true while the run goes on.
async function carryOut(
  d: WatchDeps,
  w: store.WatchRow,
  hit: store.HitRow,
  { id, kind }: { id: string; kind: 'plan' | 'question' },
  said: FixDecision,
): Promise<boolean> {
  const run = hit.fixContext?.run ?? '';
  const reply = async (yes: boolean, text?: string) => {
    await d.runs.answer(run, kind, yes, text);
    store.patchFix(d, hit.id, { asked: '', question: '' });
    return true;
  };
  if ('owner' in said) {
    store.patchFix(d, hit.id, { asked: id, question: said.owner });
    await d.runs.passOn(run, said.owner);
    store.log(d, w.id, 'the agent', `asked you: ${said.owner}`.slice(0, 300));
    tellHit(d, hit, 'fix', (h) => prompts.say.fixAsks(w, h, said.owner), { tone: 'wait' });
    return true;
  }
  if ('stop' in said) {
    dropFix(d, w, hit, said.stop);
    await d.runs.stop(run, 'the watch', said.stop);
    tellHit(d, hit, 'fix', (h) => prompts.say.fixDropped(w, h));
    return false;
  }
  if ('adopt' in said) {
    if (hit.fixState !== 'drafting') return reply(false, 'Your own pull request is open already: go on with it.');
    const named = { repo: w.repo, number: said.adopt };
    const checked = await fixRefused(d, w, named, hit);
    if ('why' in checked) return reply(false, `${checked.why}: make the fix yourself.`);
    store.patchFix(d, hit.id, { run: '', leftRun: run, asked: '', question: '' }); // from here it is that PR's fix
    await takeFix(d, w, hit, named, checked);
    await d.runs.stop(run, 'the watch', prompts.fixedElsewhere(prLink(named), checked));
    return false;
  }
  if ('answer' in said) return reply(false, said.answer);
  return kind === 'plan' ? reply(true) : reply(true, 'Go on as you propose.');
}

function patchStep(d: store.Store, watchId: string, stepId: string, change: Partial<Step>): void {
  store.patchSteps(d, watchId, (steps) => steps.map((s) => (s.id === stepId ? { ...s, ...change } : s)));
}

// The step while it still waits for this answer: taken back or answered again, there is nothing to do.
function answeredStep(d: store.Store, watchId: string, stepId: string, at: number): Step | undefined {
  const step = store.watchRow(d, watchId)?.context.steps.find((s) => s.id === stepId);
  return step?.doneAt === at && step.answer?.state === 'doing' ? step : undefined;
}

// How acting on an answer ended, kept on the step and told to the owner.
function acted(d: store.Store, watchId: string, step: Step, done: boolean, result: string): void {
  const answer = step.answer;
  if (!answer) return;
  patchStep(d, watchId, step.id, { answer: { ...answer, state: done ? 'done' : 'failed', result } });
  const w = must(d, watchId);
  store.log(d, watchId, 'the agent', `${done ? 'done' : 'couldn’t do'} "${answer.choice}": ${result}`.slice(0, 300));
  if (w.state === 'stopped') return;
  store.notify(d, watchId, 'fix', prompts.say.answered(w, step.text, result, done), [], {
    tone: done ? 'good' : 'warn',
  });
}

// The owner's answer to a step, acted on in the watch's chat: one job each, so it outlives a restart.
export async function decision(
  d: WatchDeps,
  data: { watchId: string; stepId: string; at: number } & StepData,
  checkpoint: Checkpoint,
): Promise<void> {
  const { watchId, stepId, at } = data;
  const step = answeredStep(d, watchId, stepId, at);
  if (!step) return;
  const stoppedWhy = 'The watch was stopped before it was done.';
  if (must(d, watchId).state === 'stopped') {
    acted(d, watchId, step, false, stoppedWhy);
    return;
  }
  const file = join(folder(d, watchId), `decision-${Bun.hash(`${stepId}/${at}`).toString(36)}.json`);
  const got = await aloneInChat(d, watchId, async () => {
    let sinceMs = data.sinceMs ?? d.ctx.now();
    if (!data.sent) {
      const held = await d.pausedUntil();
      if (held && held > d.ctx.now()) await limitLater(d, watchId, held);
      const w = await liveChat(d, watchId);
      d.files.remove(file);
      const record = writeRecord(d, folder(d, watchId), w);
      const url = hubOf(d.ctx, watchId);
      const told = await tellStandard(d, w, prompts.decisionPrompt({ watch: w, step, record, handover: file, url }));
      if ('error' in told) throw new Error(told.error);
      if (step.answer) patchStep(d, watchId, stepId, { answer: { ...step.answer, sent: true } });
      sinceMs = d.ctx.now();
      await checkpoint({ sent: true, sinceMs });
    }
    return awaitFile(d, must(d, watchId).thread, file, {
      watchId,
      sinceMs,
      capMs: CAPS.decisionMs,
      reminded: Boolean(data.reminded),
      retried: Boolean(data.retried),
      backMs: data.backMs,
      checkpoint,
      what: 'what you did about their answer',
    });
  });
  const now = answeredStep(d, watchId, stepId, at);
  if (!now) return;
  if (got === STOPPED) acted(d, watchId, now, false, stoppedWhy);
  else {
    const said = Acted.safeParse(got);
    if (said.success && said.data.result) acted(d, watchId, now, said.data.done, said.data.result);
    else acted(d, watchId, now, false, `${whyOf(got, 'it did not finish in time')}. Open its chat to see.`);
  }
  // behind a check running now it waits its turn (beginTurn)
  if (checking(must(d, watchId)))
    await d.jobs.add('watch-check', { watchId, now: true }, { id: `check-${watchId}-${Date.now()}` });
}

// Its watch is over, and follows the run no more: one whose fix only waits for the merge stays, its card asking the
// owner; any other stops, as does one the owner said "Not now" to.
async function letGo(d: WatchDeps, hit: store.HitRow): Promise<void> {
  const run = hit.fixContext?.run;
  const look = run ? await d.runs.look(run) : undefined;
  if (!run || !look || look.stage === 'merged') return;
  const left = look.stage === 'merge_ok' && Boolean(look.card) && hit.fixState !== 'declined';
  await d.runs.letGo(run, left ? prompts.say.leftToMerge(look.pr?.url ?? '') : '');
  if (!left) await d.runs.stop(run, 'the watch');
}

// The job that reviews a fix's PR at one commit: a new commit is a new job.
const headJob = (hitId: string, head: string) => ({
  id: `adopt-${safeId(hitId)}-${head.slice(0, 12)}`,
  fresh: true,
});

// The watch's chat has a PR no run of it made reviewed at the commit it took, with the review every PR gets: read-only, as
// nothing may be posted on a colleague's PR. Its verdict and findings stay on the hub; the owner is offered the same
// signed Merge as for the watch's own fix, unless the review asks for changes.
async function reviewPr(
  d: WatchDeps,
  w: store.WatchRow,
  hit: store.HitRow,
  data: StepData,
  checkpoint: Checkpoint,
): Promise<void> {
  const c = hit.fixContext;
  if (!c?.pr) return;
  const box = join(folder(d, w.id), `adopt-${Bun.hash(`${hit.id}/${c.sha}`).toString(36)}`);
  const file = join(box, 'decision.json');
  let sinceMs = data.sinceMs ?? d.ctx.now();
  if (!data.sent) {
    const held = await d.pausedUntil();
    if (held && held > d.ctx.now()) await limitLater(d, w.id, held);
    d.files.make(box, 0o700);
    const { pr, summary, sha: head } = c;
    const { by, title } = c.adopted ?? { by: 'the owner', title: hit.title };
    const review = await d.runs.reviewOf({ pr, about: { identifier: `#${pr.number}`, title }, box });
    const on = await liveChat(d, w.id);
    const prompt = stepMessage(d, on, {
      ...prompts.adoptReviewStep(on, hit, pr.url),
      handover: file,
      draft: join(box, 'review.json'),
      brief: () => prompts.adoptReviewPrompt({ watch: on, summary, pr, by, title, head, review }),
    });
    const told = await tellStandard(d, on, prompt);
    if ('error' in told) {
      fixFailed(d, w, hit.id, `T3 did not take the review: ${told.error}`);
      return;
    }
    sinceMs = d.ctx.now();
    await checkpoint({ sent: true, sinceMs });
  }
  const got = await awaitFile(d, must(d, w.id).thread, file, {
    watchId: w.id,
    sinceMs,
    capMs: CAPS.reviewMs,
    reminded: Boolean(data.reminded),
    retried: Boolean(data.retried),
    backMs: data.backMs,
    checkpoint,
    what: 'the review of the fix',
  });
  if (got === STOPPED) return;
  const now = store.hitRow(d, hit.id);
  // a new commit since sent its own review; the PR merged or closed meanwhile is followed, not offered
  if (now?.fixState !== 'pr_open' || now.fixContext?.sha !== c.sha || (await followFix(d, w.id, now))) return;
  const parsed = AdoptReview.safeParse(got);
  if (parsed.success) store.moveFixRow(d, hit.id, { type: 'reviewed', url: '', sha: c.sha, ...parsed.data });
  else {
    const missing = `its review did not come back: ${whyOf(got, 'nothing came back')}`;
    store.moveFixRow(d, hit.id, {
      type: 'review_skipped',
      why: got === 'late' ? 'its review ran past an hour' : missing,
    });
  }
  // the agent's own draft (a row from before) comes out of draft, so it can be merged
  if (!c.adopted && (!parsed.success || parsed.data.verdict === 'approve')) await d.gh(pulls.ready(c.pr));
  offer(d, w.id, hit.id);
}

// The fix offered to the owner: one card with Merge and Not now. A colleague's PR the review asks changes of is not
// offered: they are told it needs changes (the findings are on the hub) and may merge it on GitHub.
function offer(d: store.Store, watchId: string, hitId: string): void {
  const hit = store.hitRow(d, hitId);
  const c = hit?.fixContext;
  if (hit?.fixState !== 'reviewed' || !c?.pr) return;
  if (store.moveFixRow(d, hit.id, { type: 'offered' }) === 'changes_asked')
    store.notify(
      d,
      watchId,
      'fix',
      prompts.say.adoptedChanges(must(d, watchId), c.adopted?.by ?? 'the agent', c.pr.url),
      [],
      {
        tone: 'warn',
      },
    );
  else fixCard(d, must(d, watchId), hit.id);
}

// A fix's card: Merge (its value carries the reviewed commit, the only one it merges) and Not now.
function fixCard(d: store.Store, w: store.WatchRow, hitId: string): void {
  const hit = store.hitRow(d, hitId);
  const c = hit?.fixContext;
  if (!hit || !c?.pr) return;
  const words =
    c.review === 'approve'
      ? `review: approved${c.ci ? ', CI green' : ''}`
      : c.review === 'changes'
        ? 'review: changes asked'
        : 'not reviewed';
  const buttons: NoticeButton[] = [
    { action: 'merge', label: 'Merge', hit: hit.id, seen: c.sha },
    { action: 'decline', label: 'Not now', hit: hit.id, seen: '' },
  ];
  const { pr, adopted } = c;
  tellHit(d, hit, 'fix', (h) => prompts.say.fixReady(w, h, prLink(pr), words, adopted?.by), { buttons });
}

// The owner's Merge, 6 s after their tap (an Undo takes it back until then): as the owner, through this agent's own
// GitHub sign-in, and only the commit that was reviewed.
export async function merge(d: WatchDeps, data: { watchId: string; hitId: string }): Promise<void> {
  const hit = store.hitRow(d, data.hitId);
  const pr = hit?.fixContext?.pr;
  if (hit?.fixState !== 'merging' || !pr) return;
  const sha = hit.fixContext?.sha ?? '';
  const w = must(d, data.watchId);
  if (!sha) {
    mergeFailed(d, w, hit.id, 'no reviewed commit to pin the merge to', false);
    return;
  }
  // the owner's signed Merge, read again (not its age): one written into runs.db or the queue merges nothing
  const allow = signedApproval(d, hit.fixContext?.approval ?? '');
  const want = buttonOf({ id: w.id, action: 'merge', hit: hit.id, seen: sha });
  if (allow?.action !== want.action || allow.value !== want.value) {
    mergeFailed(d, w, hit.id, 'it carries no signed Merge of this commit', false);
    return;
  }
  store.moveFixRow(d, hit.id, { type: 'run' }); // from here an Undo is refused
  const r = await d.gh(pulls.merge(pr, sha)).catch((error: unknown) => ({ code: 1, out: why(error) }));
  if (r.code) {
    const changed = /head|match/i.test(r.out);
    mergeFailed(d, w, hit.id, r.out || 'GitHub refused it', changed);
    const now = store.hitRow(d, hit.id);
    if (changed && now) await followFix(d, w.id, now); // a PR that moved is reviewed again
    return;
  }
  store.moveFixRow(d, hit.id, { type: 'merged' });
  store.fixOver(d, w.id);
  store.notify(d, w.id, 'fix', prompts.say.merged(w, prLink(pr)), [], { tone: 'good' });
  await schedule(d, w.id);
}

// A merge GitHub refused: back to the owner, why kept on the hub. A fix that changed since its review is not offered
// again (another try would be refused the same way): the owner merges it on GitHub if they still want it.
function mergeFailed(d: store.Store, w: store.WatchRow, hitId: string, said: string, changed: boolean): void {
  const now = store.hitRow(d, hitId)?.fixState;
  if (now !== 'merging' && now !== 'merge_running') return;
  const detail = changed ? `it changed since it was reviewed (${said})` : said;
  store.moveFixRow(d, hitId, { type: 'merge_failed', why: detail.slice(0, 300) });
  const hit = store.hitRow(d, hitId);
  const sha = hit?.fixContext?.sha ?? '';
  const buttons: NoticeButton[] = changed
    ? [{ action: 'decline', label: 'Not now', hit: hitId, seen: '' }]
    : [
        { action: 'merge', label: 'Try again', hit: hitId, seen: sha },
        { action: 'decline', label: 'Not now', hit: hitId, seen: '' },
      ];
  store.notify(d, w.id, 'fix', prompts.say.mergeFailed(w, changed), buttons, { tone: 'warn' });
}

// --- the end ---------------------------------------------------------------------------------------------------------

export async function end(d: WatchDeps, data: { watchId: string }): Promise<void> {
  const w = store.watchRow(d, data.watchId);
  if (!w) return;
  // one open again for a resumed fix checks nothing more, so its window is never moved out
  if (!w.context.reopened && ((await holdEnd(d, w)) || (await extendUnsure(d, w)))) return;
  store.moveIf(d, w.id, { type: 'window_over', at: d.ctx.now() });
  await schedule(d, w.id);
}

// A usage limit never ends a watch: while one holds the model, or a check it held is still coming back, the end waits
// for the reset (and a check after it), the remaining checks run, then the watch judges.
async function holdEnd(d: WatchDeps, w: store.WatchRow): Promise<boolean> {
  const { endsAt, limitUntil } = w.context;
  const now = d.ctx.now();
  if (!endsAt || now < endsAt) return false;
  if (!(await d.online())) {
    const to = now + OFFLINE_HOLD_MS;
    return extendTo(d, w, to, 'agentlab', `${OFFLINE_SAID}, extended to ${prompts.clock(to)}`);
  }
  const held = await d.pausedUntil();
  if (held && held > now) {
    const to = held + watchEveryMs(d, w);
    return extendTo(
      d,
      w,
      to,
      'agentlab',
      `the usage limit holds until ${prompts.clock(held)}: the window waits for it and one more check, extended to ${prompts.clock(to)}`,
      Math.max(held, limitUntil),
    );
  }
  if (!store.checksOf(d, w.id).some((r) => r.state === 'running' && r.at < limitUntil)) return false;
  const to = now + CAPS.checkMs;
  return extendTo(
    d,
    w,
    to,
    'agentlab',
    `a check held by the usage limit is still coming back: the window waits for it, extended to ${prompts.clock(to)}`,
  );
}

// What a window that ends still waits on: claims under judgement or waiting for traffic, and what colleagues' PRs the
// watch adopted (not shipped, or shipped and not yet seen stopped) still need.
function stillWaiting(d: store.Store, w: store.WatchRow) {
  return {
    adopted: store.hitsOf(d, w.id).filter(store.adoptedOpen),
    unsure: store.claimsOf(d, w.id).filter((c) => c.state === 'watching'),
    waiting: store.claimsOf(d, w.id).filter((c) => claimWaiting(c.state, c.context)),
  };
}

// Its first window over and nothing left to wait for (a claim set aside or confirmed was the last): the watch judges
// now, not when an extension of the window runs out. True when it moved the end up.
function closeIfSettled(d: store.Store, id: string): boolean {
  const w = must(d, id);
  const { releasedAt, hours, endsAt } = w.context;
  const now = d.ctx.now();
  if (!releasedAt || now >= endsAt || now < releasedAt + Math.round(hours * HOUR_MS)) return false;
  const left = stillWaiting(d, w);
  if (left.unsure.length || left.waiting.length || left.adopted.length || store.queuedHits(d, id).length) return false;
  return Boolean(store.moveIf(d, id, { type: 'close_window', at: now }));
}

// A window that ends while a claim is still unsure (watching) or waiting for traffic (not observable yet), or an issue
// still waits on a colleague's PR the watch adopted, is extended, by 2 h or two checks, however long that takes: it ends
// when each claim has a verdict, or the owner stops it or sets the claim aside. A failing claim never extends it.
async function extendUnsure(d: WatchDeps, w: store.WatchRow): Promise<boolean> {
  const { endsAt, releasedAt } = w.context;
  if (!endsAt || d.ctx.now() < endsAt || !releasedAt) return false;
  const { adopted, unsure, waiting } = stillWaiting(d, w);
  if (!unsure.length && !adopted.length && !waiting.length) return false;
  const to = Math.max(endsAt, d.ctx.now()) + Math.max(UNSURE_EXTEND_MS, 2 * watchEveryMs(d, w));
  const hours = Math.round(((to - endsAt) / HOUR_MS) * 10) / 10;
  const pending = adopted.flatMap((h) =>
    h.fixContext?.pr ? [{ number: h.fixContext.pr.number, state: h.fixState }] : [],
  );
  const why = prompts.extendWhy(
    unsure.map((c) => c.spec.text),
    pending,
    waiting.map((c) => c.spec.text),
  );
  const told = prompts.extendTold(
    unsure.map((c) => c.spec),
    pending,
    waiting.map((c) => c.spec),
  );
  // told in chat once for the claims waiting on traffic, not at every 6 h look
  const toldTraffic = w.log.some((e) => e.what.includes('waiting for traffic'));
  if (!(await extendTo(d, w, to, 'agentlab', `extended it by ${hours} h: ${why}`))) return false;
  if (unsure.length || adopted.length || !toldTraffic)
    store.notify(d, w.id, 'released', prompts.say.extended(w, told, hours, to), [], {
      tone: 'wait',
    });
  return true;
}

// The window's end moved, logged, and its end job set; `limitUntil` when a usage limit's wait moved it.
async function extendTo(
  d: WatchDeps,
  w: store.WatchRow,
  endsAt: number,
  by: string,
  what: string,
  limitUntil?: number,
): Promise<boolean> {
  if (!store.moveIf(d, w.id, { type: 'extend', endsAt, limitUntil })) return false;
  store.log(d, w.id, by, what);
  await afterMove(d, w.id);
  return true;
}

// A usage limit holds the model until `until`: the window does not count that wait, so it moves out by it (once for
// each reset, and only by what an earlier wait did not cover).
async function holdWindow(d: WatchDeps, watchId: string, until: number): Promise<void> {
  const w = store.watchRow(d, watchId);
  if (!w || watchOver(w.state)) return;
  const { endsAt, limitUntil } = w.context;
  const from = Math.max(limitUntil, d.ctx.now());
  if (!endsAt || endsAt <= d.ctx.now() || until <= from) return;
  const to = endsAt + (until - from);
  await extendTo(
    d,
    w,
    to,
    'agentlab',
    `waiting ${prompts.span(until - from)} for the usage limit (resets ${prompts.clock(until)}); window extended to ${prompts.clock(to)}`,
    until,
  );
}

const OFFLINE_HOLD_MS = 10 * MINUTE_MS; // the window moves out this far ahead at a time while the internet is down
const OFFLINE_SAID = 'the internet is down: the window waits for it';

// The window does not count the time the internet is down: it moves out with each look that finds it so.
async function holdOffline(d: WatchDeps, watchId: string): Promise<void> {
  const w = store.watchRow(d, watchId);
  if (!w || watchOver(w.state)) return;
  const now = d.ctx.now();
  const { endsAt, offlineUntil = 0 } = w.context;
  if (!endsAt || endsAt <= now || offlineUntil > now + OFFLINE_HOLD_MS / 2) return;
  const until = now + OFFLINE_HOLD_MS;
  const to = endsAt + (until - Math.max(offlineUntil, now));
  if (!store.moveIf(d, w.id, { type: 'extend', endsAt: to, offlineUntil: until })) return;
  if (store.watchRow(d, w.id)?.log.at(-1)?.what !== OFFLINE_SAID) store.log(d, w.id, 'agentlab', OFFLINE_SAID);
  await afterMove(d, w.id);
}

// A step the usage limit holds: the window moves out by the wait, and the job goes back to the queue until the reset.
async function limitLater(d: WatchDeps, watchId: string, until: number): Promise<never> {
  await holdWindow(d, watchId, until);
  throw new Later(until);
}

// The verdict of a watch just done: each claim decided, the summary told, and a look into each claim that failed or
// wasn't confirmed (the model, in the watch's chat).
async function finish(d: WatchDeps, id: string): Promise<void> {
  for (const c of store.claimsOf(d, id)) {
    if (c.state !== 'watching') continue;
    const detail = c.context.detail || 'no check saw it working before the window ended';
    store.moveClaimRow(d, c, { type: 'unconfirmed', detail });
  }
  const w = must(d, id);
  const facts = summaryFacts(d, w);
  store.patchWatch(d, id, { summary: prompts.summaryText(facts) });
  tellEnd(d, must(d, id), prompts.chatSummary(facts), SUMMARY_TONE[facts.verdict]);
  const looks = store
    .claimsOf(d, id)
    .filter(
      (c) =>
        c.state === 'not_confirmed' ||
        (c.state === 'failing' && !hitsOfClaim(d, id, c.spec.id).some((h) => h.fixState)),
    )
    .slice(0, MAX_LOOKS);
  for (const c of looks)
    await d.jobs.add('watch-investigate', { watchId: id, claimId: c.id }, { id: `look-${safeId(c.id)}` });
}

// A watch done again after a resumed fix: its summary is told again only when it says something else now.
function tellAgain(d: WatchDeps, w: store.WatchRow): void {
  const facts = summaryFacts(d, w);
  const summary = prompts.summaryText(facts);
  if (summary === w.summary) return;
  store.patchWatch(d, w.id, { summary });
  tellEnd(d, must(d, w.id), prompts.chatSummary(facts), SUMMARY_TONE[facts.verdict]);
}

export function verdictFor(d: store.Store, w: store.WatchRow) {
  const hits = store.hitsOf(d, w.id);
  return verdictOf(
    store.claimsOf(d, w.id).map((c) => c.state),
    brokeBy(hits.map((h) => ({ ...h, fixed: store.fixHolder(hits, h).fixState === 'confirmed' }))),
  );
}

const SUMMARY_TONE = { verified: 'good', partly: 'warn', unverified: 'warn', failed: 'bad' } as const satisfies Record<
  Verdict,
  NoticeTone
>;

// What the end's summary says, for the hub (with each claim's why) and for a chat app (without).
export function summaryFacts(d: store.Store, w: store.WatchRow): prompts.Summary {
  const hours = w.context.releasedAt ? Math.round(((w.context.endsAt - w.context.releasedAt) / HOUR_MS) * 10) / 10 : 0;
  const claims = store.claimsOf(d, w.id).map((c) => ({
    id: c.spec.id,
    text: c.spec.text,
    state: c.state,
    detail: c.context.detail,
    aside: c.context.aside,
  }));
  const hits = store.hitsOf(d, w.id);
  const broke = hits
    .filter((h) => !h.claim)
    .map((h) => {
      const holder = store.fixHolder(hits, h); // a hit covered by another's fix PR tells that PR's outcome
      const c = holder.fixContext;
      const link = c?.pr ? prLink(c.pr) : 'its PR';
      const outcome =
        holder.fixState === 'confirmed'
          ? `fixed by ${link}, and it stopped in production`
          : holder.fixState === 'released'
            ? `${link} is in production, not yet seen to fix it`
            : holder.fixState === 'merged'
              ? c?.adopted
                ? `${link} is merged, not in production yet`
                : `fixed by ${link}`
              : holder.fixState === 'waiting_owner'
                ? `fix waiting for you${c?.pr ? `: ${prLink(c.pr)}` : ''}`
                : holder.fixState === 'changes_asked'
                  ? `${link} needs changes`
                  : c?.verdict === 'not_ours'
                    ? 'not this PR'
                    : c?.verdict === 'noise'
                      ? 'noise'
                      : 'reported';
      return { title: h.title, outcome, isNew: h.isNew };
    });
  return { number: w.number, hours, verdict: verdictFor(d, w), claims, broke };
}

// A claim that failed or wasn't confirmed, looked into by the model in the watch's chat: why, and a follow-up when
// there's a clear one. Its report is kept on the claim and told.
export async function investigate(
  d: WatchDeps,
  data: { watchId: string; claimId: string } & StepData,
  checkpoint: Checkpoint,
): Promise<void> {
  const w = must(d, data.watchId);
  const claim = store.claimsOf(d, w.id).find((c) => c.id === data.claimId);
  if (!claim || claim.context.report || (claim.state !== 'not_confirmed' && claim.state !== 'failing')) return;
  const file = join(folder(d, w.id), `look-${Bun.hash(claim.id).toString(36)}.json`);
  let thread = w.thread;
  let sinceMs = data.sinceMs ?? d.ctx.now();
  if (!data.sent) {
    const held = await d.pausedUntil();
    if (held && held > d.ctx.now()) await limitLater(d, w.id, held);
    const { spec, state } = claim;
    const { detail } = claim.context;
    const on = await liveChat(d, w.id);
    const prompt = stepMessage(d, on, {
      ...prompts.investigateStep(on, spec, state),
      handover: file,
      brief: (handover) => prompts.investigatePrompt({ watch: on, claim: spec, state, detail, handover }),
    });
    const told = await tellStandard(d, on, prompt);
    if ('error' in told) throw new Error(`Could not open the watch's chat: ${told.error}`);
    thread = told.thread;
    sinceMs = d.ctx.now();
    store.patchWatch(d, w.id, { models: { ...w.models, look: told.model } });
    await checkpoint({ sent: true, sinceMs });
  }
  const got = await awaitFile(d, thread, file, {
    watchId: w.id,
    sinceMs,
    capMs: CAPS.wakeMs,
    reminded: Boolean(data.reminded),
    retried: Boolean(data.retried),
    backMs: data.backMs,
    checkpoint,
    what: 'what you found',
  });
  if (got === STOPPED) return;
  const parsed = Investigation.safeParse(got);
  const text = parsed.success
    ? `${parsed.data.summary}${parsed.data.follow_up ? `\nFollow-up: ${parsed.data.follow_up}` : ''}`
    : 'The look into it did not come back.';
  if (!parsed.success)
    store.log(d, w.id, 'the agent', `the look into a claim did not come back: ${whyOf(got, 'it did not match')}`);
  const now = store.claimsOf(d, w.id).find((c) => c.id === claim.id);
  if (now) store.moveClaimRow(d, now, { type: 'report', text });
  if (parsed.success) store.notify(d, w.id, 'claim', prompts.say.looked(w, claim.spec.text), [], { tone: 'look' });
}

// --- a job out of tries ------------------------------------------------------------------------------------------------

// A step whose job ran out of tries is told to its machine, so nothing waits on it for ever.
export async function jobFailed(
  d: WatchDeps,
  name: string,
  data: Record<string, unknown>,
  error: string,
): Promise<void> {
  const watchId = typeof data['watchId'] === 'string' ? data['watchId'] : '';
  const w = watchId ? store.watchRow(d, watchId) : undefined;
  if (!w) return;
  const hitId = typeof data['hitId'] === 'string' ? data['hitId'] : '';
  const detail = error.slice(0, 300);
  switch (name) {
    case 'watch-wake':
      await triageFailed(d, w.id, `triage failed: ${detail}`);
      break;
    case 'watch-fix': {
      // a run it started is not left going, also one it never got to record
      const hit = store.hitRow(d, hitId);
      if (hit?.fixState === 'drafting' || hit?.fixState === 'pr_open') {
        const run = hit.fixContext?.run || runOf(hit.id);
        if (await d.runs.look(run)) {
          await d.runs.stop(run, 'the watch');
          store.patchFix(d, hitId, { run });
        }
      }
      fixFailed(d, w, hitId, detail);
      break;
    }
    case 'watch-merge':
      mergeFailed(d, w, hitId, detail, false);
      break;
    case 'watch-decision': {
      const step = answeredStep(d, w.id, String(data['stepId']), Number(data['at']));
      if (step) acted(d, w.id, step, false, `It failed: ${detail}`);
      break;
    }
    case 'watch-review': {
      // a look that failed (T3 or GitHub down): the next one reads the same
      const hit = store.hitRow(d, hitId);
      if (hit?.fixState === 'drafting' || hit?.fixState === 'pr_open') await lookAgain(d, hit);
      return;
    }
    case 'watch-explore':
    case 'watch-validate':
      if (store.moveIf(d, w.id, { type: 'failed', detail }))
        store.notify(d, w.id, 'needs', prompts.say.error(must(d, w.id)));
      break;
    case 'watch-check': {
      const checkId = typeof data['checkId'] === 'string' ? data['checkId'] : '';
      const row = store.runningChecks(d).find((r) => r.id === checkId);
      if (!row) return;
      await missAll(
        d,
        store.turnOf(d, row).filter((r) => r.state === 'running'),
        detail,
      );
      return;
    }
    case 'watch-investigate': {
      const claimId = typeof data['claimId'] === 'string' ? data['claimId'] : '';
      const c = store.claimsOf(d, w.id).find((x) => x.id === claimId);
      if (c && !c.context.report)
        store.moveClaimRow(d, c, { type: 'report', text: `Couldn’t look into it: ${detail}` });
      return;
    }
    default:
      return;
  }
  await schedule(d, w.id);
}

// --- connector sign-ins ----------------------------------------------------------------------------------------------

// Watches held on a connector's sign-in, or freed by it: what the sign-in keeper tells them when its state changes.
export async function spreadSignin(d: WatchDeps, server: string, state: SigninState, detail: string): Promise<void> {
  for (const w of store.allWatches(d, 200)) {
    if (watchOver(w.state) || !w.plan.reads.includes(server)) continue;
    if (state === 'needs_signin' && store.moveIf(d, w.id, { type: 'signin_lost', server, detail })) {
      store.notify(d, w.id, 'needs', prompts.say.signin(must(d, w.id), server));
    } else if (state === 'not_connected' && store.moveIf(d, w.id, { type: 'not_connected', server, detail })) {
      store.notify(d, w.id, 'needs', prompts.say.connect(must(d, w.id), server));
    } else if (signinUsable(state) && w.state === 'needs_you' && w.context.need?.server === server) {
      store.moveIf(d, w.id, { type: 'signed_in' });
      await retryStep(d, w.id);
    }
  }
}

// Each connector login that starts is followed to its end by a job of its own (a follower still running stays the one).
export function followLogins(ctx: Ctx, jobs: WatchJobs): void {
  ctx.logins.onStart((flow, at) => {
    const server = flow.startsWith('mcp-') ? flow.slice(4) : '';
    if (!server) return;
    void jobs
      .add('watch-signin-follow', { server, since: at }, { id: `signin-follow-${server}`, fresh: true })
      .catch((error: unknown) => {
        ctx.log.warn(`following the ${server} sign-in:`, error);
      });
  });
}

const FOLLOW_MS = 15 * MINUTE_MS; // as long as the login's session stays open after it
const FOLLOW_EVERY_MS = 2000;
const TOKEN_AFTER_MS = 1000; // the clock of a token file against the login's start

// A connector's login followed to its end: when mcp-remote writes the new token, the connector is registered with Claude
// and Codex and its sign-in checked right away (watches held on it resume), instead of at the keeper's next check. It
// stops when the login's session is gone (cancelled) or after FOLLOW_MS.
export async function signinFollow(
  d: WatchDeps,
  data: { server: string; since: number },
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  const { ctx } = d;
  const flow = connectors.flowOf(data.server);
  const until = ctx.now() + FOLLOW_MS;
  while (ctx.now() < until && !d.stopped.aborted) {
    const stored = connectors.load(ctx)[data.server];
    if (!stored?.shared) return;
    const token = connectors.tokenFiles(ctx, stored.url).find((f) => f.endsWith('_tokens.json'));
    if (token && d.files.mtimeMs(token) >= data.since - TOKEN_AFTER_MS) {
      await connectors.finishLogin(ctx, data.server);
      await d.signin.check(data.server);
      return;
    }
    if (!(await ctx.logins.sessions.active(flow))) return;
    await wait(FOLLOW_EVERY_MS);
  }
}

// --- what the owner does ---------------------------------------------------------------------------------------------

// How many asks the owner has waiting: one per watch held on them for a need, one per fix waiting for their Merge (the
// hub's Needs you lists the same, one row each, from the watches the list route shows).
// A batch's plan is one ask however many PRs share it, and not yet while one is still being read.
export function asksOf(d: store.Store): number {
  const held = store.watchesIn(d, 'needs_you').filter((w) => {
    if (!w.context.need) return false;
    if (w.context.need.kind !== 'confirm' || !w.batch) return true;
    const stand = sheet.standing(d, w);
    return stand.ready && stand.pending[0]?.id === w.id;
  }).length;
  const steps = store
    .allWatches(d, 200)
    .filter((w) => !watchOver(w.state))
    .reduce((n, w) => n + openStepsOf(d, w).length, 0);
  return held + steps + store.hitsWithFix(d, 'waiting_owner').length;
}

// The step a watch goes on with after its need is resolved.
async function retryStep(d: WatchDeps, id: string): Promise<void> {
  const w = must(d, id);
  if (w.state === 'mapping') await d.jobs.add('watch-explore', { watchId: id }, { id: `explore-${id}-${Date.now()}` });
  else if (w.state === 'validating')
    await d.jobs.add('watch-validate', { watchId: id }, { id: `validate-${id}-${Date.now()}` });
  // a triage or fix the hold cut short (its job ended, or failed out of tries) runs again where it was
  if (w.state === 'hit' && store.triageHits(d, id).length)
    await d.jobs.add('watch-wake', { watchId: id }, { ...wakeJob(w), fresh: true });
  for (const hit of store.hitsOf(d, id)) {
    if ((w.state === 'fixing' || w.state === 'hit') && (hit.fixState === 'drafting' || hit.fixState === 'pr_open'))
      await d.jobs.add('watch-fix', { watchId: id, hitId: hit.id }, { id: `fix-${safeId(hit.id)}`, fresh: true });
  }
  await afterMove(d, id);
}

const mergeJob = (hitId: string) => `merge-${safeId(hitId)}`;

// A watch the owner stopped: its steps see it over at their next look; its fixes end, and nothing it hasn't posted yet asks
// anything more. Other watches under the shared check are untouched.
async function stopped(d: WatchDeps, w: store.WatchRow, by: string): Promise<void> {
  for (const hit of store.hitsOf(d, w.id)) {
    if (!hit.fixState || !store.fixCan(hit, { type: 'stopped', why: '' })) continue;
    if (hit.fixState === 'merging') await d.jobs.cancel(mergeJob(hit.id));
    store.moveFixRow(d, hit.id, { type: 'stopped', why: `the watch was stopped by ${by}` });
    await letGo(d, hit);
  }
  for (const n of store.waitingNotices(d)) if (n.watchId === w.id) store.noticeTaken(d, n.id);
  for (const chat of [setupOf(w), w.thread]) if (chat) await d.chats.stop(chat).catch(() => undefined);
  store.log(d, w.id, by, 'stopped it');
  tellEnd(d, must(d, w.id), prompts.say.stopped(w));
  await schedule(d, w.id);
}

export async function act(d: WatchDeps, input: ActInput): Promise<string> {
  const w = store.watchRow(d, input.id);
  if (!w) throw refuse(404, 'No such watch.');
  const by = input.by || 'the owner';
  const refused = (text: string): never => {
    throw refuse(409, text);
  };
  // a confirm, merge or undo goes on only with the owner's signed approval of what it shows now (approval.ts)
  const gate = (approval: string, seen: string, hit?: string, again?: () => void): void => {
    const why = approvalRefused(d, { id: w.id, action: input.action, seen, ...(hit && { hit }) }, approval);
    if (why === CHANGED) {
      again?.();
      refused('This changed since you saw it: look at it again before you say yes.');
    }
    if (why) throw refuse(403, `Do that on the hub, or with its button in chat: ${why}.`);
  };
  switch (input.action) {
    case 'stop': {
      // one PR, or with `all` every PR of its batch still going; the others of a shared check keep running
      const stopping = input.all && w.batch ? store.batchOf(d, w).filter((m) => !watchOver(m.state)) : [w];
      if (!store.moveIf(d, w.id, { type: 'stop', by })) refused('It is already over.');
      for (const m of stopping) {
        if (m.id !== w.id && !store.moveIf(d, m.id, { type: 'stop', by })) continue;
        await stopped(d, m, by);
      }
      const rest = store.batchOf(d, w).find((m) => !watchOver(m.state));
      if (rest) askBatch(d, rest); // the PRs left no longer wait on the one stopped
      return stopping.length > 1
        ? `Stopped watching ${stopping.map((m) => `#${m.number}`).join(', ')}.`
        : `Stopped watching #${w.number}.`;
    }
    case 'extend': {
      const base = w.context.endsAt || d.ctx.now();
      if (!(await extendTo(d, w, base + Math.round(input.hours * HOUR_MS), by, `extended it by ${input.hours} h`)))
        refused('It extends once it is in production.');
      return `Watching #${w.number} ${input.hours} h longer.`;
    }
    case 'aside': {
      const claim = store.claimsOf(d, w.id).find((c) => c.spec.id === input.claim);
      if (!claim) throw refuse(409, 'That claim is not on this watch.');
      if (watchOver(w.state)) refused('The watch is over.');
      const event = input.undo ? ({ type: 'restore' } as const) : ({ type: 'set_aside' } as const);
      if (!restoreClaim(claim.state, claim.context).can(event))
        refused(
          input.undo ? 'That claim is not set aside.' : 'Only a claim still waiting for traffic can be set aside.',
        );
      store.moveClaimRow(d, claim, event);
      store.log(d, w.id, by, `${input.undo ? 'put back' : 'set aside'} the claim "${claim.spec.text}"`);
      if (!input.undo) closeIfSettled(d, w.id);
      await afterMove(d, w.id);
      return input.undo ? `Put back "${claim.spec.text}".` : `Set aside "${claim.spec.text}".`;
    }
    case 'check': {
      if (!checking(w)) refused('It checks once it is in production.');
      if (store.checksOf(d, w.id).some((r) => r.state === 'running')) refused('A check is running now.');
      await d.jobs.add('watch-check', { watchId: w.id, now: true }, { id: `check-${w.id}-${Date.now()}` });
      store.log(d, w.id, by, 'asked for a check now');
      return 'Checking now.';
    }
    case 'done': {
      const step = w.context.steps.find((s) => s.id === input.step);
      if (!step) throw refuse(404, 'No such step.');
      if (w.state === 'stopped') refused('The watch was stopped.');
      if (input.undo ? !step.doneAt : step.doneAt)
        refused(input.undo ? 'That step is not done.' : 'That step is already done.');
      const done = input.undo ? { doneAt: 0, doneBy: '' } : { doneAt: d.ctx.now(), doneBy: by };
      store.patchSteps(d, w.id, (steps) =>
        steps.map((s) => {
          if (s.id !== step.id) return s;
          const { answer: _taken, ...rest } = s;
          return { ...(input.undo ? rest : s), ...done };
        }),
      );
      // a chat still acting on the answer taken back is stopped
      if (input.undo && step.answer?.state === 'doing' && step.answer.sent && w.thread)
        await d.chats.stop(w.thread).catch(() => undefined);
      const undone = step.answer ? 'took back their answer to' : 'took back that they did';
      store.log(d, w.id, by, `${input.undo ? undone : 'marked done'}: ${step.text}`);
      if (input.undo) return step.answer ? 'Answer it again.' : 'Not done yet.';
      if (!checking(w)) return 'Marked done.';
      // behind a check running now it waits its turn (beginTurn)
      await d.jobs.add('watch-check', { watchId: w.id, now: true }, { id: `check-${w.id}-${Date.now()}` });
      return 'Marked done: checking for it now.';
    }
    case 'decide': {
      const step = w.context.steps.find((s) => s.id === input.step);
      if (!step) throw refuse(404, 'No such step.');
      if (w.state === 'stopped') refused('The watch was stopped.');
      if (step.doneAt) refused('That step is already answered.');
      if (!answerable(step)) refused('It has a command to run: mark it done instead.');
      const picked = step.decision?.options.find((o) => o.label === input.option);
      if (input.option !== undefined && !picked) refused('This changed since you saw it: look at it again.');
      const choice = picked?.label ?? input.text;
      if (!choice) throw refuse(400, 'Say what you want done.');
      const work = picked?.work ?? true;
      const at = d.ctx.now();
      const answer = { choice, own: !picked, state: work ? 'doing' : 'closed', result: '', sent: false } as const;
      patchStep(d, w.id, step.id, { doneAt: at, doneBy: by, answer });
      store.log(d, w.id, by, `answered "${choice}": ${step.text}`.slice(0, 300));
      if (!work) return `Answered: ${choice}.`;
      await d.jobs.add(
        'watch-decision',
        { watchId: w.id, stepId: step.id, at },
        { id: `decision-${safeId(w.id)}-${step.id}-${at}` },
      );
      return `Answered: ${choice}. Doing it now.`;
    }
    case 'confirm': {
      if (w.context.need?.kind !== 'confirm') refused('Nothing to approve.');
      // a batch's one Allow covers the plans of every PR of it waiting on one, once the others are read
      const stand = w.batch ? sheet.standing(d, w) : undefined;
      if (stand && !stand.ready)
        refused('The other pull requests of this batch are still being read: allow them together.');
      const members = stand ? stand.pending : [w];
      // an Allow shown another plan (it was mapped again since) approves nothing: the new plan is asked for
      gate(input.approval, sheet.seenFor(d, w), undefined, () => {
        askConfirmOf(d, w);
      });
      const plans = members.map(store.planOf);
      const allowed: store.WatchRow[] = [];
      for (const m of members) {
        if (!store.moveIf(d, m.id, { type: 'confirmed' })) continue;
        const shown = {
          reads: m.plan.reads,
          asks: m.asks,
          tools: m.plan.tools,
          ...(stand && { batch: plans }),
        };
        store.approve(d, m.repo, shown, by, input.approval);
        store.patchWatch(d, m.id, { asks: [] });
        const what = [...m.plan.reads.map((s) => `reading ${s}`), ...m.asks.map((a) => `${a.server}/${a.tool}`)];
        store.log(d, m.id, by, `approved ${what.join(', ')} for #${m.number}`);
        allowed.push(m);
      }
      if (!allowed.length) refused('Nothing to approve.');
      for (const m of allowed) await retryStep(d, m.id);
      return `Watching ${allowed.map((m) => `#${m.number}`).join(', ')} to production.`;
    }
    case 'answer': {
      store.patchWatch(d, w.id, { answer: input.text });
      if (!store.moveIf(d, w.id, { type: 'answered' })) refused('It is not waiting for that.');
      store.log(d, w.id, by, 'said what to change');
      await retryStep(d, w.id);
      return 'Thanks: mapping it again with that.';
    }
    case 'retry': {
      const need = w.context.need?.kind;
      const event = need === 'error' ? 'retry' : 'signed_in';
      if (!store.moveIf(d, w.id, { type: event })) refused('Nothing to retry.');
      store.log(d, w.id, by, 'retried it');
      await retryStep(d, w.id);
      return 'Going on.';
    }
    case 'merge':
    case 'undo':
    case 'decline': {
      const hit = store.hitRow(d, input.hit);
      if (hit?.watchId !== w.id || !hit.fixState) throw refuse(404, 'No such fix.');
      if (input.action !== 'decline')
        gate(input.approval, hit.fixContext?.sha ?? '', hit.id, () => {
          if (hit.fixState === 'waiting_owner') fixCard(d, w, hit.id);
        });
      const event =
        input.action === 'merge'
          ? { type: 'merge' as const, by, approval: input.approval }
          : input.action === 'undo'
            ? { type: 'undo' as const }
            : { type: 'decline' as const, by };
      try {
        store.moveFixRow(d, hit.id, event);
      } catch {
        refused(input.action === 'undo' ? 'Too late: it is merging.' : 'That fix is not waiting for you any more.');
      }
      const url = hit.fixContext?.pr?.url ?? 'the fix';
      if (input.action === 'merge') {
        store.log(d, w.id, by, `merged ${url}`);
        await d.jobs.cancel(mergeJob(hit.id));
        await d.jobs.add('watch-merge', { watchId: w.id, hitId: hit.id }, { id: mergeJob(hit.id), delayMs: UNDO_MS });
        return `Merging #${hit.fixContext?.pr?.number ?? ''} in 6 s.`;
      }
      if (input.action === 'undo') {
        await d.jobs.cancel(mergeJob(hit.id));
        store.log(d, w.id, by, `took back the merge of ${url}`);
        return 'Undone: nothing was merged.';
      }
      store.log(d, w.id, by, `declined ${url}`);
      store.fixOver(d, w.id);
      await schedule(d, w.id);
      return 'Left it unmerged.';
    }
  }
}
