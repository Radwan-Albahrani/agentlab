// The companion side of pull request review and QA (the generic part is in reviewer/). Every review asked for is a
// `review` job on the reviews queue: it opens the lead chat (its start retried with backoff, a restarted job continuing
// the chat it started) and holds one of the queue's slots ("Reviews at a time", the queue's global concurrency) until
// the review ends, a pause on the usage limit or a sign-in included: that chat is woken outside the queue (Accounts'
// nudge), so only a held slot keeps "Reviews at a time" true. The 1.5 s pass (tick) follows the chats to their outcome
// as before; a batch's one "All N reviews done" is its `review-batch` job, the parent of the batch's review jobs (a
// flow). What a card says about a review that waits is read from its job, never kept beside it.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type {
  CardRow,
  Counts,
  Detail,
  GithubBeat,
  GithubStatus,
  PullReview,
  PullRow,
  RunPos,
} from '@agentlab/platform/companion';
import { writeFileAtomic, writeJsonAtomic } from '@agentlab/platform/files';
import { defineJob, delayUntil, handle, idle, nextTry, reasonText, stateOf } from '@agentlab/platform/queue';
import { addFlow } from '@agentlab/platform/queue/flow';
import { prLinks, prUrl } from '@agentlab/core/pull-rules';
import { errorText, plural } from '@agentlab/platform/utils/text';
import { stamp } from '@agentlab/platform/utils/time';
import { DelayedError, UnrecoverableError, type Job, type Queue } from 'bullmq';
import { z } from 'zod';
import { chat } from '../features/channels/index.ts';
import * as config from '../entry/companion/config.ts';
import { COMP, FILES, NAME, POLL, log } from '../entry/companion/config.ts';
import { REVIEW, REVIEW_ENDS, STACK, type ReviewState } from './fsm.ts';
import * as jobs from './jobs.ts';
import { later } from './later.ts';
import * as machine from './machine.ts';
import * as notices from './notices.ts';
import { bridgeClient as t3, projects } from '../features/chats/index.ts';
import * as prompts from './prompts.ts';
import { App, GitHubError, type GitHub } from './reviewer/github.ts';
import * as brief from './reviewer/prompt.ts';
import * as pulls from './reviewer/pulls.ts';
import type { Target, Thread } from './reviewer/pulls.ts';
import * as report from './reviewer/report.ts';
import type { Finding, Severity } from './reviewer/report.ts';
import { NO_MODELS } from '@agentlab/platform/review/brief';
import * as triage from '@agentlab/platform/review/triage';
import {
  Origin,
  type Asker,
  type Json,
  type Outcome,
  type Review,
  type ReviewBatch,
  type ReviewEntry,
  type ReviewStack,
  type Task,
} from './shapes.ts';
import { key, keyOf, newTask, reviewOf, save, state, taskChat } from './state.ts';
import * as tasks from './tasks.ts';
import { firstSentence, noEmoji } from '@agentlab/platform/chat/text';
import { isRecord, pyStr as str } from '@agentlab/platform/utils/json';
import { say } from '@agentlab/platform/chat/when';

export const APP_ID = 'github-app-id.txt';
export const APP_KEY = 'github-app-key.pem';
const IMAGES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const STACK_LINK = /github\.com\/([\w.-]+\/[\w.-]+)\/stacks?\/(\d+)/g;
const ASKED = /^\W*(review|qa|test|check)\b/i;
const PR_REF = /github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)|#(\d+)\b/g;
const LEADING_REF = /^\s*(?:<?https?:\/\/\S*github\.com\/\S+\/pull\/\d+\S*|[\w./-]*#\d+\b)\s*[:,.-]?\s*/;
// A PR or stack link as readable() leaves it, with or without its scheme:
// "github.com/o/r/pull/1 (https://github.com/o/r/pull/1)".
const LINK_TEXT = /\(?<?(?:https?:\/\/)?(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|stacks?)\/\d+[^\s)>]*>?\)?/g;
// The footer Slack adds to a message sent through an AI app: "*Sent using* @Claude", or the app's name ("Claude Code MCP").
const FOOTER = /[*_]*Sent using[*_]*\s+(?:<@\w+>|@[\w.-]+|[A-Z][\w.-]*(?:[ \t]+[A-Z][\w.-]*)*)/g;
const WORDS = /[a-z]{3,}/i;

type AskKind = 'review' | 'task';
type Pr = [repo: string, number: number];

// What a message asks the companion for: reviews of `prs` and `stacks`, or a task; `why` says what decided it.
export interface Reading {
  kind: AskKind;
  prs: Pr[];
  stacks: Pr[];
  why: string;
}

// A review asked for (origin null: from the hub or the agent's Docket).
export interface Queued {
  id: string;
  repo: string;
  number: number;
  origin: Origin | null;
}

export const status: GithubStatus = { ready: false, bot: '', accounts: [], at: 0, error: '' };
export const PEOPLE_EVERY = 3600;
let cached: { with: string; app: GitHub | null } = { with: '', app: null };

function now(): number {
  return Date.now() / 1000;
}

// The GitHub App from Secrets (rebuilt when they change), or null.
export function app(): GitHub | null {
  const ident = config.optionalSecret(APP_ID);
  const pem = config.optionalSecret(APP_KEY);
  if (!ident || !pem) {
    Object.assign(status, { ready: false, error: 'not set up' });
    return null;
  }
  if (cached.with !== `${ident}\n${pem}`) cached = { with: `${ident}\n${pem}`, app: new App(ident, pem) };
  return cached.app;
}

export const PULLS_EVERY = 120; // seconds between re-reads of the open PRs (a poll scheduler), so the hub's list is fresh

// Re-read the open PRs; a failure keeps the last list.
export async function refresh(): Promise<void> {
  const a = app();
  if (!a) {
    state.pulls = [];
    save();
    return;
  }
  try {
    const found = await pulls.openPulls(a);
    const accounts = (await a.installations()).map((i) => i.account);
    const bot = await a.slug();
    state.pulls = found;
    Object.assign(status, { ready: true, error: '', bot, accounts, at: now() });
  } catch (error) {
    log.warn('pull requests unavailable:', errorText(error));
    Object.assign(status, { error: errorText(error).slice(0, 200), at: now() });
  }
  await refreshPeople(a);
  save();
}

// The poll scheduler's run: the list re-read (the pass publishes it on its next beat).
export async function refreshPulls(): Promise<void> {
  await refresh();
}

// Hourly: who can work on the repos with open PRs, and the App's private repos (the hub's pickers). Failures keep the
// last lists.
async function refreshPeople(a: GitHub): Promise<void> {
  const known = state.github_people;
  if (known && now() - known.at < PEOPLE_EVERY) return;
  let found = known?.list ?? [];
  try {
    found = await pulls.people(a, state.pulls ?? []);
  } catch (error) {
    log.warn('GitHub people unavailable:', errorText(error));
  }
  let repos = state.github_repos?.list ?? [];
  try {
    repos = (await a.repositories())
      .filter((r) => r.private)
      .map((r) => r.name)
      .sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : x.toLowerCase() > y.toLowerCase() ? 1 : 0));
  } catch (error) {
    log.warn('GitHub repositories unavailable:', errorText(error));
  }
  state.github_people = { at: now(), list: found };
  state.github_repos = { at: now(), list: repos };
}

// [key, task] of the newest review of this PR, or [null, null].
export function latest(prId: string): [string, Task] | [null, null] {
  let best: [string, Task] | [null, null] = [null, null];
  for (const [k, t] of Object.entries(state.tasks)) {
    if (reviewOf(t).id !== prId) continue;
    if (best[1] === null || t.start > best[1].start) best = [k, t];
  }
  return best;
}

// The hub's PR list, each with its latest review (card: publish.card). A queued review names its job: the hub reads
// from the jobs API whether it waits for a slot, retries (and when) or failed (and why).
export function rows(card: (k: string, t: Task) => CardRow): PullRow[] {
  const queued = new Map(
    run()
      .filter((e) => REVIEW.is(e.state, 'queued'))
      .map((e) => [e.id ?? '', e]),
  );
  const entries = run();
  const runPos = new Map<string, RunPos>(
    entries.map((e, i) => [e.id ?? '', { n: i + 1, of: entries.length, done: Boolean(verdictOf(e)) }]),
  );
  const newest = new Map<string, [string, Task]>();
  for (const [tk, task] of Object.entries(state.tasks)) {
    const pr = reviewOf(task).id;
    const had = pr ? newest.get(pr) : undefined;
    if (pr && (!had || task.start > had[1].start)) newest.set(pr, [tk, task]);
  }
  const out: PullRow[] = [];
  for (const p of state.pulls ?? []) {
    const found = newest.get(p.id);
    let review: PullReview | null = null;
    const waiting = queued.get(p.id);
    if (waiting) {
      review = { status: 'queued', outcome: queuedWhy(), task: '', head: '', at: '' };
      if (waiting.job) review.job = waiting.job;
    } else if (found) {
      const [k, t] = found;
      const c = card(k, t);
      const r = reviewOf(t);
      review = {
        status: c.status,
        outcome: r.summary || c.outcome,
        task: k,
        head: r.published || r.head || '',
        at: t.start,
        url: r.url ?? '',
      };
      if (r.counts) review.counts = r.counts;
      if (r.plan) {
        const { complexity, risk, guard, sized, reviewer, advised } = r.plan;
        review.plan = {
          complexity,
          risk,
          guard,
          sized,
          reviewer: reviewer.model,
          ...(advised ? { advised } : {}),
          lanes: r.plan.lanes.length,
          models: triage.detailLine(r.plan),
        };
      }
      const pause = c.status === 'paused' ? machine.paused(t) : null;
      if (pause) review.resumes_at = pause.resumes_at;
      if (pause?.why === 'signin') review.signin = true;
      if (r.detail && !['working', 'waiting', 'paused'].includes(c.status)) review.detail = r.detail as Detail;
    }
    const pos = runPos.get(p.id);
    if (review && pos) review.run = pos;
    out.push({ ...p, review });
  }
  return out;
}

// What a queued review waits for, as far as the companion knows without asking the queue: a slot, or nothing.
function queuedWhy(): string {
  return busy() >= config.reviewSlots() ? 'Waiting for a free slot' : 'Starting';
}

// Review chats running now.
function busy(): number {
  return Object.values(state.tasks).filter((t) => reviewOf(t).id && machine.running(t)).length;
}

function noApp(): string {
  return 'the GitHub App is not set up yet (Secrets: github-app-id.txt and github-app-key.pem)';
}

// Queue a review of repo#number (origin: the chat message that asked); returns a problem or ''.
export async function request(repo: string, number: number, origin: Origin | null = null): Promise<string> {
  const a = app();
  if (!a) return noApp();
  try {
    if ((await a.installationFor(repo)) === null) {
      return `I can't see ${repo}: the GitHub App is not installed on ${repo.split('/')[0]}`;
    }
  } catch (error) {
    if (error instanceof GitHubError) return `GitHub did not answer (${error.message})`;
    throw error;
  }
  const prId = `${repo}#${number}`;
  const [, t] = latest(prId);
  if ((t && machine.running(t)) || queuedEntry(prId)) return `${prId} is already being reviewed`;
  const e = await joinBatch({ id: prId, repo, number: Math.trunc(number), origin });
  save();
  await enqueue(e);
  return '';
}

export interface FromSlack {
  by?: string | null; // a colleague asking (questions go to the owner, the result back to them)
  anyWords?: boolean; // PR links are enough
  approvedBy?: string | null;
  via?: string | null;
}

// Start a review of each PR this message asks for; false means it asks for none (an ordinary task).
export async function fromSlack(
  channel: string,
  threadTs: string,
  triggerTs: string,
  text: string,
  opts: FromSlack = {},
): Promise<boolean> {
  const by = opts.by ?? null;
  const r = read(text, opts.anyWords ?? false);
  let { prs, stacks } = r;
  if (r.kind === 'review' && !prs.length && !stacks.length && threadTs !== triggerTs) {
    // "review this" under links
    const root = (await chat.threadMessages(channel, threadTs, triggerTs)).slice(0, 1);
    const said = root[0] ? chat.readable(root[0].raw_text) : '';
    prs = links(said);
    stacks = stackLinks(said);
  }
  if (r.kind === 'review' && !prs.length && !stacks.length) {
    // "review #5922": the one open PR with that number
    const n = /#(\d+)\b/.exec(rest(chat.ask(text)));
    const hits: Pr[] = (state.pulls ?? []).filter((p) => n && p.number === Number(n[1])).map((p) => [p.repo, p.number]);
    prs = hits.length === 1 ? hits : [];
  }
  const wanted = r.kind === 'review' && Boolean(prs.length || stacks.length);
  log.info(`${channel} ${triggerTs}:`, wanted ? 'review' : 'task', '-', r.why);
  if (!wanted) return false;
  const via = opts.via || chat.via(channel);
  let thread = threadTs;
  if (threadTs === triggerTs) {
    // a new top-level message: the app may open a thread for it (Telegram: a topic)
    const [first] = prs;
    const [firstStack] = stacks;
    const title = first
      ? `Review ${short(`${first[0]}#${first[1]}`)}`
      : `Review stack ${firstStack?.[0]}#${firstStack?.[1]}`;
    thread = await chat.threadFor(channel, triggerTs, title);
  }
  const origin: Origin = { channel, thread_ts: thread, trigger_ts: triggerTs, via };
  if (by) origin.by = by;
  if (opts.approvedBy) origin.approved_by = opts.approvedBy;
  const asked = await askAll(prs, stacks, origin, by);
  const refused = asked.filter(([, p]) => p);
  const [only] = refused;
  if (only && refused.length === 1 && asked.length === 1) {
    await chat.post(channel, thread, only[1], { md: `:warning: Not reviewing: ${only[1]}.` });
  } else if (refused.length) {
    const why = new Map<string, string[]>();
    for (const [label, p] of refused) why.set(p, [...(why.get(p) ?? []), label]);
    const lines = [...why].map(([p, names]) => `- ${names.join(', ')}: ${p}`).join('\n');
    await chat.post(channel, thread, `Not reviewing ${refused.length} of them`, {
      md: `:warning: Not reviewing:\n${lines}`,
    });
  }
  if (refused.length < asked.length) await chat.react(channel, triggerTs, 'eyes');
  return true;
}

// The agent's "review" item: a review of each linked PR or stack, followed in the task's thread by whoever the task
// is for. Returns [what was queued or followed, the problems].
export async function fromTask(task: Task, given: unknown): Promise<[string[], string[]]> {
  const said = Array.isArray(given) ? given.map((x) => str(x)).join(' ') : str(given ?? '');
  const prs = links(said);
  const stacks = stackLinks(said);
  if (!prs.length && !stacks.length) return [[], ['"prs" has no GitHub pull request or stack links']];
  const p = machine.party(task);
  const by = p.kind === 'colleague' ? p.user : null;
  const origin: Origin = {
    channel: task.channel,
    thread_ts: task.thread_ts,
    trigger_ts: task.trigger_ts || task.thread_ts,
    via: task.audit ? task.audit.via : 'from a task',
  };
  if (by) origin.by = by;
  const done = await askAll(prs, stacks, origin, by);
  log.info(`${keyOf(task)}: the agent handed ${prs.length} PRs and ${stacks.length} stacks to review`);
  return [
    done.filter(([, why]) => !why).map(([label]) => label),
    done.filter(([, why]) => why).map(([l, w]) => `${l}: ${w}`),
  ];
}

// The words of a readable message besides its PR and stack links and Slack's "Sent using" footer.
function rest(msg: string): string {
  return msg.replace(FOOTER, ' ').replace(LINK_TEXT, ' ').trim();
}

// Decide what a message asks for. A review: PR or stack links and nothing else, or words that start with
// review/qa/test/check (anyWords: links with any words, or "review" anywhere). Anything else is a task.
export function read(text: string, anyWords = false): Reading {
  const msg = chat.ask(text).trim();
  const prs = links(msg);
  const stacks = stackLinks(msg);
  const left = rest(msg);
  const linked = `${plural(prs.length, 'PR link')} and ${plural(stacks.length, 'stack link')}`;
  if (ASKED.test(left) || (anyWords && /\breview/i.test(left))) {
    return { kind: 'review', prs, stacks, why: `asked for a review; ${linked}` };
  }
  if (!prs.length && !stacks.length) return { kind: 'task', prs: [], stacks: [], why: 'no PR or stack link' };
  if (anyWords || !WORDS.test(left)) return { kind: 'review', prs, stacks, why: `${linked} and no other ask` };
  return { kind: 'task', prs, stacks, why: `words besides the links: '${firstSentence(left, 60)}'` };
}

// Ask for each stack, then for each PR none of those stacks holds: a PR sent beside its own stack is reviewed once, in
// the stack's turn. Returns [label, problem or ''] per stack and PR asked for.
async function askAll(prs: Pr[], stacks: Pr[], origin: Origin, by: string | null): Promise<[string, string][]> {
  const out: [string, string][] = [];
  const held = new Set<string>();
  for (const [repo, n] of stacks) {
    const [problem, members] = await askStack(repo, n, origin);
    for (const m of members) held.add(m);
    out.push([stackLabel(repo, n), problem]);
  }
  for (const [repo, n] of prs) {
    if (!held.has(`${repo}#${n}`)) out.push([short(`${repo}#${n}`), await askOne(repo, n, origin, by)]);
  }
  return out;
}

// The stacks under review (finished ones are dropped).
function stacksNow(): ReviewStack[] {
  return state.review_stacks ?? [];
}

function stackLabel(repo: string, number: number): string {
  return `${repo.split('/').at(-1)} stack #${number}`;
}

// Start reviewing a stack, one PR at a time from the bottom. Returns [problem or '', the ids of its PRs, so the same
// message's links to them aren't reviewed twice].
async function askStack(repo: string, number: number, origin: Origin): Promise<[string, Set<string>]> {
  const a = app();
  if (!a) return [noApp(), new Set()];
  let members: pulls.StackPull[];
  try {
    members = await pulls.stack(a, repo, number);
  } catch (error) {
    if (error instanceof GitHubError) return [`I couldn't read it from GitHub (${error.message})`, new Set()];
    throw error;
  }
  const ids = new Set(members.map((m) => `${repo}#${m.number}`));
  const sid = `${repo}/stack/${number}`;
  if (stacksNow().some((s) => s.id === sid)) return ['that stack is already being reviewed, one PR at a time', ids];
  const still = members.filter((m) => m.open).length;
  if (!still) return ['none of its pull requests is open', ids];
  const s: ReviewStack = {
    id: sid,
    repo,
    number,
    state: STACK.first('reviewing'),
    origin,
    current: null,
    seen: [],
    size: members.length,
    started: stamp(),
  };
  state.review_stacks = [...stacksNow(), s];
  const label = stackLabel(repo, number);
  await chat.noteOnly(
    origin.channel,
    origin.thread_ts,
    `:books: ${label}: ${plural(still, 'open pull request')}, reviewed one at a time from the bottom.`,
  );
  await advance(s, members);
  if (!STACK.is(s.state, 'reviewing')) await endStack(s);
  save();
  log.info(`${sid}: reviewing ${still} of ${members.length} PRs one at a time`);
  return ['', ids];
}

// Take the stack's next PR: the lowest open one not taken yet. One under review already (asked for on its own) is
// waited for, not run again; one reviewed since the stack started is skipped. None left: done.
async function advance(s: ReviewStack, given: pulls.StackPull[] | null = null): Promise<void> {
  let members = given;
  if (!members) {
    const a = app();
    try {
      if (!a) throw new GitHubError(0, 'the GitHub App is not set up');
      members = await pulls.stack(a, s.repo, s.number);
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      log.warn(`${s.id}: GitHub did not answer, trying again next poll (${error.message})`);
      return;
    }
  }
  s.size = members.length;
  const origin = s.origin;
  const by = origin?.by ?? null;
  for (const m of members) {
    if (s.seen.includes(m.number)) continue;
    s.seen.push(m.number);
    const prId = `${s.repo}#${m.number}`;
    const on = going(prId);
    if (on) {
      if (origin && by) await follow(on, origin, by, false);
    } else if (!m.open || reviewedSince(prId, s.started)) {
      continue;
    } else {
      const problem = origin ? await askOne(s.repo, m.number, origin, by) : await request(s.repo, m.number);
      if (problem) {
        log.info(`${s.id}: skipping ${prId}: ${problem}`);
        continue;
      }
    }
    s.current = prId;
    return;
  }
  s.current = null;
  s.state = STACK.to(s.state, 'done');
}

// A review of this PR started at or after `started` (ISO), and has ended.
function reviewedSince(prId: string, started: string): boolean {
  const [, t] = latest(prId);
  return Boolean(t) && (t?.start ?? '') >= started && !machine.running(t ?? ({} as Task));
}

// Move each stack on once its current PR's review ended: to the next PR, or done. A stopped review stops the stack;
// one waiting on the owner's answer holds it.
async function stacksTick(): Promise<void> {
  for (const s of stacksNow()) {
    const cur = s.current;
    if (cur) {
      const e = run().findLast((x) => x.id === cur);
      const v = e ? verdictOf(e) : null;
      if (queuedEntry(cur) || (e && (v === null || v === 'asked'))) continue;
      if (v === 'stopped') s.state = STACK.to(s.state, 'stopped');
    }
    if (STACK.is(s.state, 'reviewing')) await advance(s);
    if (!STACK.is(s.state, 'reviewing')) await endStack(s);
    save();
  }
}

// Drop a finished stack, telling the thread it was asked in.
async function endStack(s: ReviewStack): Promise<void> {
  state.review_stacks = stacksNow().filter((x) => x.id !== s.id);
  const label = stackLabel(s.repo, s.number);
  const md = STACK.is(s.state, 'stopped')
    ? `:black_square_for_stop: ${label}: stopped at ${short(s.current ?? '')}; the PRs above it were left.`
    : `:checkered_flag: ${label}: every open pull request reviewed.`;
  if (s.origin) await chat.noteOnly(s.origin.channel, s.origin.thread_ts, md);
  log.info(`${s.id}: ${s.state}`);
}

// A stack's line on the batch card.
function stackLine(s: ReviewStack): string {
  const at = s.current ? ` · now ${short(s.current)}` : '';
  return `:books: ${stackLabel(s.repo, s.number)} · ${s.seen.length} of ${s.size} taken${at} · one at a time`;
}

// Queue (or follow) one asked-for review; returns a problem or ''.
async function askOne(repo: string, number: number, origin: Origin, by: string | null): Promise<string> {
  const on = by ? going(`${repo}#${number}`) : null;
  if (on && by) {
    // already queued or running: follow that review
    await follow(on, origin, by, false);
    await show();
    save();
    return '';
  }
  return request(repo, number, origin);
}

// The batch's entry for this PR while it is queued or running, or null.
function going(prId: string): ReviewEntry | null {
  return run().findLast((e) => e.id === prId && [null, 'asked'].includes(verdictOf(e))) ?? null;
}

// The batch's entry for this PR while its job waits to start it, or null.
function queuedEntry(prId: string): ReviewEntry | null {
  return run().find((e) => e.id === prId && REVIEW.is(e.state, 'queued')) ?? null;
}

// A review of this PR waits for its job to start it.
export function queued(prId: string): boolean {
  return queuedEntry(prId) !== null;
}

// A queued review no colleague asked for (a Docket hand-over's) that is no longer wanted: its job goes before it opens a
// chat, and the review ends stopped. False when there is none, or someone asked for it in chat.
export async function unqueue(prId: string, why: string): Promise<boolean> {
  const e = queuedEntry(prId);
  if (!e || askers(e).length) return false;
  if (onQueue() && e.job) {
    const job = await reviewsQueue().getJob(e.job);
    if (job && (await job.isActive())) return false; // it is starting: stopped once it runs
    await job?.remove();
  }
  await finish(e, 'stopped', why);
  save();
  return true;
}

// The PR's head commit now, as the App sees it; '' when it cannot tell.
export async function headOf(repo: string, number: number): Promise<string> {
  const a = app();
  if (!a) return '';
  try {
    return (await pulls.facts(a, repo, number)).head;
  } catch (error) {
    if (error instanceof GitHubError) return '';
    throw error;
  }
}

// The colleagues following this review.
function askers(e: ReviewEntry): Asker[] {
  return e.for ?? [];
}

// Their name as the chat knows it now (it learns names after the first look), else as it was when they asked.
function askerName(a: Asker): string {
  const now = chat.name(a.user);
  return now && now !== a.user ? now : a.name;
}

// Keep a colleague posted on a review: an "On it" message whose status line follows it, then the result.
async function follow(e: ReviewEntry, origin: Origin, by: string, isNew = true): Promise<void> {
  const ch = origin.channel;
  const thr = origin.thread_ts;
  const name = short(e.id ?? '');
  const pr = `[${name}](${e.url})`;
  if (askers(e).some((a) => a.user === by)) {
    await chat.post(ch, thr, `Reviewing ${name}`, {
      md: `:mag: Still on it: ${pr}. Updates are in your first thread.`,
    });
    return;
  }
  const line = await progress(e);
  const head = isNew ? `:mag: On it: reviewing ${pr}.` : `:mag: Already on it: ${pr} was asked for before you.`;
  const md = `${head} I'll keep this updated and reply here when it's done.`;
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
  const t = state.tasks[e.task ?? ''];
  if (t) {
    t.review ??= {};
    const r = t.review;
    r.asked_by ??= [];
    if (!r.asked_by.includes(by)) r.asked_by.push(by);
  }
}

// --- what a review's job says -------------------------------------------------------------------------------------

export type JobLook = 'waiting' | 'active' | 'retrying' | 'failed' | 'completed' | 'gone';

export interface JobState {
  state: JobLook;
  ahead: number; // reviews waiting before it
  nextTryAt: number | null; // epoch seconds, while retrying
  reason: string; // its last failure
}

function onQueue(): boolean {
  return jobs.queues().length > 0;
}

function reviewsQueue(): Queue {
  return jobs.queue(jobs.QUEUES.reviews);
}

// A review job's state, read from the queue (inline, in tests: from the runs so far, waiting until it ran).
export async function jobState(e: ReviewEntry): Promise<JobState> {
  const id = e.job ?? '';
  if (!onQueue()) {
    const ran = jobs.inlineRuns().find((r) => r.id === id);
    if (ran) return { state: ran.error ? 'failed' : 'completed', ahead: 0, nextTryAt: null, reason: ran.error };
    const before = run().slice(0, run().indexOf(e));
    const ahead = before.filter((x) => REVIEW.is(x.state, 'queued') && !jobs.inlineRuns().some((r) => r.id === x.job));
    return { state: id ? 'waiting' : 'gone', ahead: ahead.length, nextTryAt: null, reason: '' };
  }
  const q = reviewsQueue();
  const job = id ? await q.getJob(id) : undefined;
  if (!job) return { state: 'gone', ahead: 0, nextTryAt: null, reason: '' };
  const bull = await job.getState();
  const reason = reasonText(job.failedReason) ?? '';
  const state = stateOf(bull, job.attemptsMade);
  if (state === 'delayed' || state === 'retrying') {
    const at = await nextTry(q, id);
    const nextTryAt = at === null ? null : at / 1000;
    return { state: state === 'retrying' ? 'retrying' : 'waiting', ahead: 0, nextTryAt, reason };
  }
  if (state === 'active' || state === 'failed' || state === 'completed')
    return { state, ahead: 0, nextTryAt: null, reason };
  const waiting = (await q.getWaiting(0, -1)).filter((j) => j.name === reviewJob.name && j.timestamp < job.timestamp);
  return { state: 'waiting', ahead: waiting.length, nextTryAt: null, reason };
}

// A colleague's live status line for a review.
async function progress(e: ReviewEntry): Promise<string> {
  const st = look(e);
  if (st === 'queued') {
    const job = await jobState(e);
    if (job.state === 'retrying' && job.nextTryAt) {
      return `:hourglass_flowing_sand: Queued · trying again at ${say(job.nextTryAt, 'near')}`;
    }
    return `:hourglass_flowing_sand: Queued · ${job.ahead ? `${job.ahead} ahead` : 'next up'}`;
  }
  if (st === 'reviewing') {
    const bits = ['Reviewing', ...(e.began ? [`started ${say(e.began, 'near')}`] : [])];
    const n = state.tasks[e.task ?? '']?.workers_said ?? 0;
    if (n) bits.push(`${plural(n, 'reviewer')} on it`);
    return `:arrows_counterclockwise: ${bits.join(' · ')}`;
  }
  if (st === 'waiting')
    return `:raised_hand: Waiting for ${chat.name(config.owner())} to answer a question from the review`;
  if (st === 'signin') return `:double_vertical_bar: Waiting for ${chat.name(config.owner())} to sign in again`;
  if (st === 'paused') {
    const when = e.paused ? `resumes at ${say(e.paused, 'near')}` : 'resumes when it resets';
    return `:double_vertical_bar: Paused for the usage limit · ${when}`;
  }
  const [icon, label] = VERDICTS[st as Verdict];
  return `${icon} ${label}${e.ended ? ` · ${say(e.ended, 'near')}` : ''}`;
}

// Edit a colleague's status line when it changed; true if it did.
async function statusLine(e: ReviewEntry, a: Asker): Promise<boolean> {
  const line = await progress(e);
  if (!a.msg || line === a.shown) return false;
  a.shown = line;
  await chat.update(a.channel, a.msg, `Reviewing ${short(e.id ?? '')}`, { md: a.md, note: line });
  return true;
}

async function keepPosted(): Promise<void> {
  for (const e of run()) {
    // who asked, on the task too (reviews started before it was recorded there)
    const t = state.tasks[e.task ?? ''];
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

// Every pull request the text links, once each, in the order written.
function links(text: string | null | undefined): Pr[] {
  return unique(prLinks(text ?? '').map((p) => [p.repo, p.number]));
}

// Every GitHub stack the text links (github.com/<owner>/<repo>/stack/<number>), once each.
function stackLinks(text: string | null | undefined): Pr[] {
  return unique([...(text ?? '').matchAll(STACK_LINK)].map((m) => [m[1] ?? '', Number(m[2])]));
}

function unique(prs: Pr[]): Pr[] {
  const seen = new Set<string>();
  return prs.filter(([r, n]) => !seen.has(`${r}#${n}`) && Boolean(seen.add(`${r}#${n}`)));
}

// PR id -> newest review task posting into this thread.
function here(channel: string, threadTs: string): Map<string, Task> {
  const found = new Map<string, Task>();
  for (const t of Object.values(state.tasks)) {
    const r = reviewOf(t);
    if (t.channel !== channel || t.thread_ts !== threadTs || !r.id) continue;
    const had = found.get(r.id);
    if (!had || t.start > had.start) found.set(r.id, t);
  }
  return found;
}

export function inThread(channel: string, threadTs: string): boolean {
  return here(channel, threadTs).size > 0;
}

// The review task a reply in this thread is for, 'which' when several could be, or null (not a review's). Several
// reviews of a batch share its thread: a reply naming a PR (#5922) goes to that review, else to the one waiting for an
// answer, else to the one running. others: the thread has an ordinary task, which takes the rest.
export function forReply(
  channel: string,
  threadTs: string,
  text: string,
  opts: { others?: boolean } = {},
): Task | 'which' | null {
  const found = [...here(channel, threadTs).values()];
  if (!found.length) return null;
  const numbers = new Set([...chat.ask(text).matchAll(PR_REF)].map((m) => Number(m[1] ?? m[2])));
  if (numbers.size) {
    const named = found.filter((t) => numbers.has(reviewOf(t).number ?? -1));
    return named.length === 1 ? (named[0] ?? null) : null;
  }
  const waiting = found.filter((t) => machine.asking(t) && (machine.running(t) || machine.outcome(t) === 'asked'));
  if (waiting.length === 1) return waiting[0] ?? null;
  if (opts.others) return null;
  const running = found.filter((t) => machine.running(t));
  if (running.length === 1 && !waiting.length) return running[0] ?? null;
  if (waiting.length || running.length) return 'which';
  return found.length === 1 ? (found[0] ?? null) : null;
}

// Pass a reply on to its review, without the leading PR reference that picked it.
export async function answer(task: Task, text: string, files: Json[] | null, ts: string): Promise<void> {
  const msg = chat.ask(text).replace(LEADING_REF, '').trim();
  await tasks.followUp(task, msg || text, files, ts, 'thread');
}

// Several reviews here could take that reply: say how to pick one.
export async function which(channel: string, threadTs: string): Promise<void> {
  const going = [...here(channel, threadTs).values()].filter((t) => machine.running(t) || machine.asking(t));
  const [first] = going;
  if (!first) return;
  const names = going.map((t) => `#${reviewOf(t).number}`).join(', ');
  await chat.post(channel, threadTs, 'Which review is that for?', {
    md:
      `:point_up: Several reviews are going here (${names}). Start your reply with the PR, like ` +
      `\`#${reviewOf(first).number} …\`, so it reaches the right one.`,
  });
}

export const PRUNE_EVERY = 30 * 86400;

// Monthly pulls.pruneEvidence of old QA screenshots.
export async function pruneTick(): Promise<void> {
  const a = app();
  const evidence = config.evidenceRepo();
  if (!a || !evidence) return;
  if (state.evidence_pruned === undefined) {
    state.evidence_pruned = now();
    save();
  }
  if (now() - (state.evidence_pruned ?? 0) < PRUNE_EVERY) return;
  state.evidence_pruned = now();
  save();
  let dropped: number;
  try {
    dropped = await pulls.pruneEvidence(a, evidence, now());
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    log.warn('evidence prune failed:', error.message);
    COMP.event('failed', `Could not prune ${evidence}`, { detail: error.message.slice(0, 300), ok: false });
    return;
  }
  if (dropped) COMP.event('cleanup', `Pruned ${dropped} old QA screenshots from ${evidence}`);
}

// --- the jobs -----------------------------------------------------------------------------------------------------

// T3 didn't start a review's chat (it may be restarting): worth another try.
export class StartFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartFailedError';
  }
}

const ReviewData = z.object({
  id: z.string(),
  repo: z.string(),
  number: z.number().int(),
  origin: Origin.nullable(),
  task: z.string().optional(), // the review task, once its chat started (a re-run follows it, never starts another)
});

export const reviewJob = defineJob({
  queue: jobs.QUEUES.reviews,
  name: 'review',
  schema: ReviewData,
  title: (d) => `Review ${d.id}`,
  // its chat once it started, else the PR
  link: (d) => taskChat(d.task) ?? { label: d.id, href: prUrl(d) },
});

const BatchData = z.object({ first: z.string() });

export const batchJob = defineJob({
  queue: jobs.QUEUES.reviews,
  name: 'review-batch',
  schema: BatchData,
  title: () => 'Report on the batch of PR reviews once all are done',
});

export const AGENT_WAIT = 15; // seconds a start waits while the agent restarts, without using up a try
export const SLOT_LOOK = 3; // seconds a start waits for "Reviews at a time" to have room, without using up a try

// A job id from a review's request: one per asking message (else per `at`: the hub's request time), never ':'.
function jobIdFor(item: Queued, at = String(Date.now())): string {
  return `review-${item.repo}-${item.number}-${item.origin?.trigger_ts ?? at}`.replace(/[^\w.-]/g, '-');
}

// The batch job's id: from the first review job of the batch.
function batchIdOf(b: ReviewBatch): string {
  const first = (b.prs ?? []).find((e) => e.job)?.job ?? `old-${b.card ?? 'card'}`;
  return `batch-${first}`.replace(/[^\w.-]/g, '-');
}

function dataOf(e: ReviewEntry, origin: Origin | null): z.input<typeof ReviewData> {
  const id = e.id ?? '';
  const at = id.lastIndexOf('#');
  return { id, repo: id.slice(0, at), number: Number(id.slice(at + 1)), origin };
}

const origins = new Map<string, Origin | null>(); // job id -> where its review was asked, until the job is queued

// Queue the entry's review job: in a running batch, a child of the batch's job.
async function enqueue(e: ReviewEntry): Promise<void> {
  const id = e.job ?? '';
  const data = dataOf(e, origins.get(id) ?? null);
  origins.delete(id);
  const b = batch();
  const opts = { jobId: id, ignoreDependencyOnFailure: true };
  if (!onQueue() || !b) {
    await jobs.enqueue(reviewJob, data, opts);
    return;
  }
  const q = reviewsQueue();
  const parent = batchIdOf(b);
  if ((b.prs ?? []).find((x) => x.job) === e) {
    await addFlow(q.opts.connection, {
      name: batchJob.name,
      queueName: q.name,
      data: BatchData.parse({ first: id }),
      opts: { ...batchJob.options, jobId: parent },
      children: [
        {
          name: reviewJob.name,
          queueName: q.name,
          data: ReviewData.parse(data),
          opts: { ...reviewJob.options, ...opts },
        },
      ],
    });
    return;
  }
  try {
    await jobs.enqueue(reviewJob, data, { ...opts, parent: { id: parent, queue: q.qualifiedName } });
  } catch (error) {
    log.warn(`${id}: not in its batch's flow (${errorText(error)})`); // a batch from before the flows
    await jobs.enqueue(reviewJob, data, opts);
  }
}

// The entry a review job runs, in the current batch.
function entryOf(jobId: string): ReviewEntry | null {
  return run().findLast((e) => e.job === jobId) ?? null;
}

// A start that failed for a passing reason (T3, GitHub or the network down) is tried again.
function passing(error: unknown): boolean {
  return (
    error instanceof StartFailedError ||
    (error instanceof GitHubError && error.status >= 500) ||
    (error instanceof Error && ['TypeError', 'TimeoutError', 'AbortError'].includes(error.name))
  );
}

// Run again in `seconds` without using up a try (the queue), or leave it waiting (inline).
async function later_(job: Job, seconds: number, why: string): Promise<never> {
  if (onQueue() && job.token) {
    await job.moveToDelayed(Date.now() + seconds * 1000, job.token);
    throw new DelayedError(why);
  }
  throw new Error(why);
}

// The review job: open the chat (or follow the one a run before this opened), then hold the slot until the review
// ended. Inline (tests) it returns once the chat is open: the pass follows it either way.
async function runReview(data: z.output<typeof ReviewData>, job: Job, cancelled: AbortSignal): Promise<string> {
  const id = job.id ?? '';
  cancelled.addEventListener('abort', () => void stopCancelled(id, job, String(cancelled.reason)));
  const item: Queued = { id: data.id, repo: data.repo, number: data.number, origin: data.origin };
  if (!data.task) {
    let e = entryOf(id);
    if (!e || verdictOf(e)) e = await joinBatch(item, id); // retried after it failed, or its batch ended
    if (!(await t3.agentUp())) await later_(job, AGENT_WAIT, 'the agent is restarting');
    // a slot of the queue is not enough: reviews working (or held, and first in line) fill "Reviews at a time" too
    if (onQueue() && working().length + held().length >= config.reviewSlots())
      await later_(job, SLOT_LOOK, 'a free slot');
    try {
      const k = await openChat(item, e, id);
      await job.updateData({ ...data, task: k });
    } catch (error) {
      const why = errorText(error);
      const last = !passing(error) || job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
      if (!last) {
        log.warn(`review start failed (try ${job.attemptsMade + 1}), trying again:`, data.id, why);
        throw error;
      }
      log.warn('review start failed:', data.id, why);
      await finish(e, 'failed', `Couldn't start: ${why.slice(0, 200)}`);
      COMP.event('failed', `Could not review ${data.id}`, { detail: why.slice(0, 300), ok: false });
      throw passing(error) ? error : new UnrecoverableError(why);
    }
  }
  if (!onQueue()) return 'started';
  for (;;) {
    const x = entryOf(id);
    const v = x ? verdictOf(x) : 'gone';
    if (v && !publishing.has(x?.task ?? '')) return v;
    // a review paused on a limit or a sign-in keeps its slot: its chat is woken outside this queue, so a freed slot would
    // let another review start beside the resumed ones
    if (x && REVIEW.is(x.state, 'waiting')) await delayUntil(Date.now() + LOOK_AGAIN * 1000, 'an answer');
    await idle(POLL * 1000);
  }
}

// The owner cancelled the review's job: its chat stops and the review ends, saying who stopped it; stopped only once
// T3's database shows the chat settled, else failed with its chat still running.
async function stopCancelled(id: string, job: Job, by: string): Promise<void> {
  try {
    const task = state.tasks[(job.data as { task?: string }).task ?? ''];
    let why = '';
    if (task?.thread) {
      task.stop_cause = 'agentlab'; // the interrupt this causes is no restart's cut
      const res = await t3.stop(task.thread);
      if (!res.ok) why = `T3 refused the stop (${t3.replyText(res).slice(0, 200)})`;
      else if (!(await t3.settles(task.thread))) why = `T3 still shows it running after ${t3.SETTLE_WAIT_S} s`;
    }
    const e = entryOf(id);
    if (e && !verdictOf(e) && why) await finish(e, 'failed', `Cancelled by ${by}, but ${why}: stop it in T3`);
    else if (e && !verdictOf(e)) await finish(e, 'stopped', `Cancelled by ${by}`);
  } catch (error) {
    log.warn('stopping a cancelled review:', id, errorText(error));
  }
}

export const LOOK_AGAIN = 60; // seconds between looks at a review that waits on the owner

// Whether a review job that failed only because restarts left it stalled can go on: it has not opened its chat yet,
// or that chat is still known here (the run again follows it, never opens another).
export function resumable(job: Job): boolean {
  if (job.name !== reviewJob.name) return true;
  const data = ReviewData.safeParse(job.data);
  if (!data.success) return false;
  return !data.data.task || Boolean(state.tasks[data.data.task]);
}

// The batch's end, once every review in it ended (its children ran) and no stack has more to come.
async function runBatch(_data: z.output<typeof BatchData>, job: Job): Promise<void> {
  const b = batch();
  if (!b || batchIdOf(b) !== job.id) return; // that batch already ended
  if (!finished(b)) {
    if (onQueue()) await later_(job, 5, 'reviews joined the batch after it was done');
    return;
  }
  await wrapUp(b);
  keepEnded(b);
  delete state.review_batch;
  save();
}

jobs.register(handle(reviewJob, runReview), handle(batchJob, runBatch));

let slots = { queue: null as Queue | null, n: 0 };

// "Reviews at a time": the reviews queue's global concurrency, set again whenever the hub's setting changed.
export async function useSlots(): Promise<void> {
  const want = config.reviewSlots();
  if (!onQueue() || (want === slots.n && reviewsQueue() === slots.queue)) return;
  await reviewsQueue().setGlobalConcurrency(want);
  slots = { queue: reviewsQueue(), n: want };
  log.info(`reviews at a time: ${want}`);
}

// A batch entry still queued whose job is gone (or that never had one: queued by the Python companion) goes back in
// line: nothing else would ever start it.
async function requeueLost(): Promise<void> {
  const entries = [...run()];
  for (const e of entries) {
    if (!REVIEW.is(e.state, 'queued') || e.task) continue;
    if (e.job && (await jobState(e)).state !== 'gone') continue;
    e.job ??= jobIdFor({ ...dataOf(e, null), origin: null }, `lost-${batch()?.card ?? ''}`);
    save();
    log.info('review back in the queue:', e.id);
    await enqueue(e);
  }
}

export const SLOT_NUDGE =
  'Continue: this review was held because more reviews were working than "Reviews at a time" allows, and a slot is ' +
  'free now. Nothing failed: this chat and every helper it started (subagents, T3 child threads, delegated tasks) were ' +
  'stopped only to make room. Pick up exactly where you left off. Before anything else, check each helper you ' +
  'started and start again, with the same brief, any whose run was stopped.';
export const RESUME_GRACE = 120; // seconds a "continue" to a held review may take before it is told again

function slotHeld(t: Task): boolean {
  return machine.paused(t)?.why === 'slot';
}

function byAge(a: Task, b: Task): number {
  return (a.turn?.at ?? 0) - (b.turn?.at ?? 0);
}

// The review chats working now, oldest first, whatever started them: running (a usage-limit or sign-in wait included,
// T3 or the companion wakes it there), not one waiting on an answer, not one held over the cap unless just told to go on.
function working(at = Date.now() / 1000): Task[] {
  return Object.values(state.tasks)
    .filter((t) => reviewOf(t).id && machine.running(t) && !machine.asking(t))
    .filter((t) => !slotHeld(t) || at - (machine.paused(t)?.told ?? 0) < RESUME_GRACE)
    .sort(byAge);
}

// The review chats held over the cap and not told to go on yet, oldest first.
function held(at = Date.now() / 1000): Task[] {
  return Object.values(state.tasks)
    .filter((t) => reviewOf(t).id && machine.running(t) && slotHeld(t))
    .filter((t) => at - (machine.paused(t)?.told ?? 0) >= RESUME_GRACE)
    .sort(byAge);
}

// A running review chat beyond "Reviews at a time" is stopped with its helpers and held (paused 'slot').
async function holdOver(t: Task, at: number): Promise<void> {
  let helpers: string[] = [];
  try {
    helpers = (await t3.snapshot(t.thread, t.seen)).workers.filter(([, , busy]) => busy).map(([id]) => id);
  } catch {
    return; // T3 can't be read now: held on a later pass, never stopped half
  }
  t.stop_cause = 'agentlab'; // the interrupt this causes is no restart's cut
  const res = await t3.stop(t.thread);
  if (!res.ok) {
    delete t.stop_cause;
    log.warn('holding a review over reviews at a time:', t.thread, t3.replyText(res).slice(0, 200));
    return;
  }
  for (const id of helpers) await t3.stop(id);
  machine.pause(t, at, null, null, 'slot');
  log.info('review held over reviews at a time:', reviewOf(t).id);
  COMP.event('paused', `Held for a free slot: ${reviewOf(t).id}`, {
    task: keyOf(t),
    detail: `more reviews were working than ${config.reviewSlots()} at a time; it carries on when one ends`,
  });
}

// "Reviews at a time", whatever let a chat past it (a limit's resume, a restart, a job that lost its slot, a lowered
// setting): the working count is the one owner. The newest chats over the cap are held, and free slots go to held
// reviews oldest first, ahead of any review not started yet.
export async function keepSlots(): Promise<void> {
  const cap = config.reviewSlots();
  const at = Date.now() / 1000;
  for (const t of working(at).slice(cap)) if (!machine.paused(t)) await holdOver(t, at); // a limit's wait works nothing
  for (const t of held(at)) {
    if (working(at).length >= cap) break;
    const p = machine.paused(t);
    if (!p) continue;
    p.told = at;
    const res = await t3.send(t.thread, SLOT_NUDGE);
    if (!res.ok) {
      delete p.told;
      log.warn('telling a held review to go on:', t.thread, t3.replyText(res).slice(0, 200));
    }
  }
  save();
}

// The 1.5 s pass's part: stacks moved on, the batch's reviews followed to their end, colleagues kept posted.
export async function tick(): Promise<void> {
  await useSlots();
  await stacksTick(); // first: a stack's next PR is queued in this same pass
  await tidy();
  await requeueLost();
  await settle();
  await keepSlots();
  await followEnded();
  await followReruns();
  await keepPosted();
}

// --- the batch: every review asked for while others are queued or running; it ends when all finished. It has one card
// message, edited as its reviews move; each finished review replies in the card's thread.

type Verdict = 'approved' | 'changes' | 'failed' | 'stopped' | 'asked';
export const VERDICTS: Readonly<Record<Verdict, readonly [string, string]>> = {
  approved: [':white_check_mark:', 'Approved'],
  changes: [':octagonal_sign:', 'Changes requested'],
  failed: [':x:', 'Failed'],
  stopped: [':black_square_for_stop:', 'Stopped'],
  asked: [':raised_hand:', 'Waiting for your answer'],
};

// The current batch, or null. {channel, thread (null: the card is top level), card, prs: [entry]}.
function batch(): ReviewBatch | null {
  return state.review_batch ?? null;
}

function run(): ReviewEntry[] {
  return batch()?.prs ?? [];
}

// Where the batch's replies go: the card's own thread, or the thread the card sits in.
function threadOf(b: ReviewBatch): string | null {
  return b.thread || b.card || null;
}

// Add a requested review to the batch (a new batch goes in the owner's asking thread, else the owner's DM); jobId: the
// job it is (else a new one's).
async function joinBatch(item: Queued, jobId: string | null = null): Promise<ReviewEntry> {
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
    state: REVIEW.first('queued'),
    job: jobId ?? jobIdFor(item),
  };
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

// 'org/app#5922' -> 'app#5922'.
function short(prId: string): string {
  return prId.split('/').at(-1) ?? prId;
}

function clip(text: string | null | undefined, limit: number): string {
  const t = String(text ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
  if (t.length <= limit) return t;
  const cut = t.slice(0, limit - 1);
  const space = cut.lastIndexOf(' ');
  return `${space > -1 ? cut.slice(0, space) : cut}…`;
}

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

// How the review ended (fsm.REVIEW_ENDS), or null while it is queued or running.
export function verdictOf(e: ReviewEntry): Verdict | null {
  const s = REVIEW.of(e.state);
  return REVIEW_ENDS.includes(s) ? (s as Verdict) : null;
}

// The entry's state as the card shows it: a run that ended on a question waits for the owner too, and so does one
// paused for sign-in.
function look(e: ReviewEntry): Look {
  const s = REVIEW.of(e.state);
  if (s === 'paused' && e.signin) return 'signin';
  const t = state.tasks[e.task ?? ''];
  if (s === 'paused' && t && slotHeld(t)) return 'queued'; // held over the cap: it waits for a slot as a queued one
  return s === 'asked' ? 'waiting' : s;
}

const NO_COUNTS: Counts = { findings: 0, blocking: 0, open: 0, open_blocking: 0, qa: '' };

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
function resetOf(prs: readonly ReviewEntry[]): number | null {
  const times = prs.map((e) => e.paused).filter((x): x is number => Boolean(x));
  return times.length ? Math.max(...times) : null;
}

// Every review in the batch ended and no stack has more to come.
function finished(b: ReviewBatch): boolean {
  const prs = b.prs ?? [];
  return prs.length > 0 && !stacksNow().length && prs.every((e) => verdictOf(e));
}

// [text, md, note] of the batch card. Exported for tests.
export function cardOf(b: ReviewBatch): [string, string, string] {
  const prs = b.prs ?? [];
  const stacks = b === batch() ? stacksNow() : []; // the stacks under review belong to the live batch
  const done = prs.every((e) => verdictOf(e)) && !stacks.length;
  const head = `${done ? 'Reviewed' : 'Reviewing'} ${plural(prs.length, 'pull request')}`;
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
  let md = `${done ? ':checkered_flag:' : ':mag:'} **${head}**${bits.map((x) => ` · ${x}`).join('')}`;
  const ordered = [...prs].sort((x, y) => LOOK_ORDER.indexOf(look(x)) - LOOK_ORDER.indexOf(look(y)));
  md += `\n${ordered.map(line).join('\n')}`;
  md += stacks.map((s) => `\n${stackLine(s)}`).join('');
  let note: string;
  if (done) note = `Finished ${say(null, 'day')}`;
  else if (count('signin'))
    note = "The agent's sign-in expired · each review carries on by itself once you sign in again";
  else if (count('paused'))
    note = 'Paused for the usage limit · the agent says "continue" to each a minute after it resets';
  else if (b !== batch()) note = 'Continued in T3 · results follow in the thread';
  else note = `Up to ${config.reviewSlots()} run at a time · questions and results follow in the thread`;
  return [[head, ...bits].join(' · '), md, note];
}

let showing: Promise<void> = Promise.resolve();

// Post the batch card, or edit it in place (edits don't notify); one at a time, so a card is posted once.
async function show(of: ReviewBatch | null = batch()): Promise<void> {
  const next = showing.then(async () => {
    const b = of;
    if (!b?.prs?.length) return;
    const [text, md, note] = cardOf(b);
    if (b.card) await chat.update(b.channel ?? '', b.card, text, { md, note });
    else b.card = await chat.post(b.channel ?? '', b.thread ?? null, text, { md, note });
  });
  showing = next.catch(() => {});
  await next;
}

// A batch whose card the chat app refused: post it again.
async function tidy(): Promise<void> {
  const b = batch();
  if (b && !b.card) await show();
}

function doneMd(e: ReviewEntry): string {
  const [icon, label] = VERDICTS[e.state as Verdict];
  const title = e.title ? `: ${e.title}` : '';
  return `${icon} **${label}** · [${e.id}](${e.link})${title}${e.detail ? `\n${e.detail}` : ''}`;
}

// Close a review's entry: edit the card, and reply in the batch thread unless the batch's done message will say it (a
// batch of one); thread: [channel, ts] of a review whose batch already ended.
async function finish(
  e: ReviewEntry,
  verdict: ReviewState,
  detail = '',
  link = '',
  thread: [string, string | null] | null = null,
): Promise<void> {
  if (!e.state) e.state = REVIEW.first('reviewing'); // a re-run from the thread after its batch ended: its own entry
  e.state = REVIEW.to(e.state, verdict);
  Object.assign(e, { detail, link: link || e.url, ended: now() });
  delete e.paused;
  delete e.signin;
  const t = state.tasks[e.task ?? ''];
  if (verdict !== 'asked' && t?.thread) {
    // its checkouts go now (a question keeps them)
    const res = await t3.release(t.thread);
    if (!res.ok) log.warn('worktree release failed:', e.id, t3.replyText(res));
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
  } else {
    md = `${VERDICTS[verdict][0]} The review of [${name}](${e.url}) ${verdict}; ${chat.name(config.owner())} has the details.`;
    plain = VERDICTS[verdict][1];
  }
  const ok = Boolean(
    await chat.post(asker.channel, asker.thread, `Review of ${name}: ${VERDICTS[verdict][1].toLowerCase()}`, { md }),
  );
  COMP.event('sent', `Review result for ${name}`, {
    to: askerName(asker),
    detail: ok ? plain : `${chat.APP()} refused it`,
    ok,
  });
}

// [verdict, detail] of a review task that stopped without publishing; reminded: it was sent NUDGE once.
function ended(t: Task | undefined, reminded = false): [ReviewState, string] {
  const outcome = t ? machine.outcome(t) : '';
  if (outcome === 'stopped') return ['stopped', t?.pause_closed ? `${CANCELLED}${t.pause_closed}` : ''];
  if (outcome === 'asked') return ['asked', 'It asked you a question in the thread.'];
  if (outcome === 'failed') return ['failed', firstSentence(noEmoji(t?.latest ?? ''), 200) || 'The agent run failed.'];
  const said = firstSentence(noEmoji(t?.latest ?? ''), 200);
  const how = reminded ? ', even after a reminder' : '';
  return ['failed', `It ended without posting a review${how}${said ? `: ${said}` : '.'}`];
}

// The one reminder: sent to a review chat whose turn ended (not stopped, asked or failed; its helpers all done) without
// handing over review.json.
export const NUDGE =
  'Your turn ended without handing the review over, so nothing is on the pull request yet. A summary in this chat is' +
  ' not a hand-over: only {box}/review.json is. No helper of yours is still running, so collect what they reported' +
  ' and finish the steps your brief lists (qa.md when QA ran), then write {box}/review.json. A clean review is still' +
  ' handed over: "findings": [] when nothing clears the bar, and the companion records it as approved. The companion' +
  ' posts it through its GitHub App; never post, comment or approve on GitHub yourself. Then settle this chat' +
  ' (t3_thread_organize, action "settle") and end with the one-line summary.';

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
function rerunEnded(task: Task, _outcome: Outcome, _completed: boolean): void {
  const r = reviewOf(task);
  const k = keyOf(task);
  state.review_reruns ??= [];
  const reruns = state.review_reruns;
  const open = [batch(), ...endedBatches()].flatMap((b) => (b?.prs ?? []).filter((e) => !verdictOf(e)));
  const followed = new Set([...open, ...reruns].map((e) => e.task));
  if (r.id && !r.published && !followed.has(k))
    reruns.push({ id: r.id, url: r.url ?? '', title: r.title ?? '', task: k });
}

tasks.onTurnEnd(rerunEnded);

async function followReruns(): Promise<void> {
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
function rerunOf(k: string): ReviewEntry | null {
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
async function settle(): Promise<void> {
  const b = batch();
  if (!b) return;
  if (await followBatch(b)) await show(b);
  await tellPaused(b);
  if (batch() === b && finished(b)) await jobs.enqueue(batchJob, { first: batchIdOf(b) }, { jobId: batchIdOf(b) });
}

// The batch's thread hears once that its reviews wait for sign-in, and once that they wait out the usage limit.
async function tellPaused(b: ReviewBatch): Promise<void> {
  const prs = b.prs ?? [];
  if (prs.some((e) => REVIEW.is(e.state, 'paused') && e.signin) && !b.signin_told) {
    b.signin_told = true;
    await chat.post(b.channel ?? '', threadOf(b), 'Waiting for you to sign in again', {
      md: ":double_vertical_bar: The agent's sign-in expired, so the reviews wait for you to sign in again; each carries on by itself once you do.",
    });
    save();
  }
  const limited = prs.some((e) => REVIEW.is(e.state, 'paused') && !e.signin);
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
  const cancelled = prs.filter((e) => REVIEW.is(e.state, 'stopped') && e.detail?.startsWith(CANCELLED));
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
async function reopen(b: ReviewBatch, e: ReviewEntry): Promise<void> {
  const was = REVIEW.of(e.state);
  e.state = REVIEW.to(e.state, 'reviewing');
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
    if (REVIEW.is(e.state, 'asked', 'failed', 'stopped') && t && machine.running(t)) {
      await reopen(b, e);
      changed = true;
    }
    const stopped = REVIEW.is(e.state, 'stopped');
    if (stopped && e.counts && t && !machine.running(t) && machine.outcome(t) !== 'stopped') {
      await finishPublished(e, t); // its verdict reached GitHub, but the state machine used to refuse it here
      continue;
    }
    if (verdictOf(e) || !e.task || publishing.has(e.task)) continue;
    if (t && machine.running(t)) {
      const paused = machine.paused(t);
      const next: ReviewState = machine.asking(t) ? 'waiting' : paused ? 'paused' : 'reviewing';
      if (!REVIEW.is(e.state, next)) {
        e.state = REVIEW.to(e.state, next);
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

// --- reviews that run again after their batch ended -------------------------------------------------------------

export const ENDED_KEPT = 3 * 86400; // seconds an ended batch is kept (tasks.FOLLOW_FOR: a chat is followed that long)

function endedBatches(): ReviewBatch[] {
  return state.review_ended ?? [];
}

function endedAt(b: ReviewBatch): number {
  return Math.max(0, ...(b.prs ?? []).map((e) => e.ended ?? 0));
}

// Keep ended batch b, its card and entries, for reviews continued in T3; batches older than ENDED_KEPT go.
function keepEnded(b: ReviewBatch): void {
  const at = now();
  const kept = endedBatches().filter((x) => x.card !== b.card && at - endedAt(x) < ENDED_KEPT);
  state.review_ended = [...kept, b];
}

// The batch entry e is in: the live batch, or one that ended.
function batchOf(e: ReviewEntry): ReviewBatch | null {
  const b = batch();
  if (b?.prs?.includes(e)) return b;
  return endedBatches().find((x) => x.prs?.includes(e)) ?? null;
}

// The newest entry of review task k, in the live batch or one that ended.
function entryOfTask(k: string): ReviewEntry | null {
  for (const b of [batch(), ...endedBatches().toReversed()]) {
    const e = b?.prs?.findLast((x) => x.task === k);
    if (e) return e;
  }
  return null;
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
async function followEnded(): Promise<void> {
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
async function wrapUp(b: ReviewBatch): Promise<void> {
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

// A rung that failed because the agent is restarting waits for it and asks the same rung again (a restart never sends the
// review down the ladder to the deep tier); a rung that failed with the agent up gives way to the next.
const askRung: triage.Ask = async (prompt, rung) => {
  for (;;) {
    const seen = { away: false };
    const call: triage.Call = async (p, tier, effort) => {
      const got = await t3.triage(p, tier, effort);
      seen.away = got.away === true;
      return got;
    };
    const text = await triage.askRung(call, prompt, rung);
    if (text !== null || !seen.away || !(await t3.agentBack())) return text;
  }
};

// The tiers and lanes the sizing ladder picks for the PR (`triage.ladder`, which always ends in a plan), or the one
// tier the owner fixed for reviews. Null (the plain brief on the agent's default model) only when the agent's Accounts
// reports no models.
export async function size(f: pulls.Facts): Promise<triage.Plan | null> {
  const view = await t3.models();
  if (!view?.tiers) return null;
  const fixed = view.settings.uses.reviews;
  if (fixed !== 'ladder') return triage.fixed(f, fixed);
  const a = app();
  const diff = async (): Promise<string | null> => {
    if (!a) return null;
    try {
      return await pulls.diffText(a, f, triage.MAX_DIFF);
    } catch {
      return null; // the diff could not be read: the standard tier is skipped, and the deep one sizes it from the facts
    }
  };
  const plan = await triage.ladder(f, askRung, diff);
  log.info('review sized', `${f.repo}#${f.number}`, triage.modelsLine(plan));
  return plan;
}

// The lead chat of a review, with its brief, PR facts and a short-lived token in its outbox folder; -> the task key.
async function openChat(item: Queued, e: ReviewEntry, requestId: string): Promise<string> {
  const a = app();
  if (!a) throw new GitHubError(0, 'the GitHub App is not set up');
  const f = await pulls.facts(a, item.repo, item.number);
  if (f.state !== 'open') throw new GitHubError(0, `the PR is ${f.state}`);
  if (f.fork) throw new GitHubError(0, 'it comes from a fork; only branches of the repository itself are run here');
  const b = batch();
  const card = b?.card;
  if (!b || !card) throw new Error(`${chat.APP()} refused the batch's message`);
  const ch = b.channel ?? '';
  const tts = threadOf(b) ?? card;
  const [, before] = latest(`${f.repo}#${f.number}`);
  const rereview = before ? (reviewOf(before).published ?? '') : '';
  const folder = `review-${f.repo.replaceAll('/', '-')}-${f.number}-${Math.floor(now())}`;
  const box = join(FILES, 'outbox', folder);
  mkdirSync(box, { recursive: true });
  writeFileAtomic(join(box, 'pr.md'), brief.prMd(f), { mode: 0o644 });
  writeJsonAtomic(join(box, 'threads.json'), f.threads);
  writeFileAtomic(join(box, '.token'), await a.token(f.installation), { mode: 0o600 });
  const whereTo = await projects.route('review', '', '', f.repo);
  const inProject = whereTo.by === 'repo';
  const agentBox = prompts.outbox(folder);
  const plan = await size(f);
  const message = brief.lead(f, {
    owner: chat.name(config.owner()),
    box: agentBox,
    workdir: inProject ? '' : `${agentBox}/code`,
    project: inProject ? whereTo.project : '',
    rereview,
    plan,
    models: (await t3.models())?.tiers?.tiers ?? NO_MODELS,
  });
  const prId = `${f.repo}#${f.number}`;
  const title = `Review ${short(prId)}: ${f.title}`.slice(0, 90);
  const [tid, err] = await t3.startThread(
    whereTo.project,
    title,
    message,
    requestId,
    plan?.reviewer.model ?? 'default',
    plan?.reviewer.effort,
  );
  if (!tid) throw new StartFailedError(`T3 didn't start the chat: ${err}`);
  const known = Object.entries(state.tasks).find(([, t]) => t.thread === tid);
  if (known) return known[0]; // a run before this one opened it (the start is keyed by the job's id)
  const origin = item.origin;
  const how = origin
    ? tasks.audit(origin.by || chat.owner(origin.channel), origin.via, origin.approved_by ?? null)
    : tasks.audit(config.owner(), 'from the hub');
  const k = `${key(ch, tts)}:${folder}`; // several reviews share the batch thread
  const review: Review = {
    id: prId,
    repo: f.repo,
    number: f.number,
    url: f.url,
    head: f.head,
    installation: f.installation,
    rereview,
    author: f.author,
    title: f.title,
    asked_by: askers(e).map((x) => x.user), // colleagues who asked for it (the hub's "started by")
    ...(plan ? { plan } : {}),
  };
  const t = newTask(ch, tts, tid, title, folder, card, null, whereTo, {
    key: k,
    audit: how,
    review,
    party: machine.partyOf(),
  });
  machine.beginTurn(t, 'system', 'thread');
  Object.assign(e, { task: k, title: f.title, url: f.url, rereview, began: now() });
  e.state = REVIEW.to(e.state, 'reviewing');
  save();
  await show();
  log.info('review started', prId, tid);
  COMP.event('started', title, { task: k, detail: `${prId} at ${f.head.slice(0, 7)}` });
  return k;
}

// --- publishing: review.json -> GitHub as the App -----------------------------------------------------------------

const publishing = new Set<string>(); // review tasks whose review.json is being posted; their end waits for it

// A review's review.json, taken by the outbox in the pass: published in the background (a GitHub call takes seconds, a
// review with QA dozens), its end left alone (settle, followReruns) until it is recorded.
export function handOver(task: Task, box: string, data: Json): void {
  const k = keyOf(task);
  publishing.add(k);
  later(`publishing the review of ${reviewOf(task).id}`, async () => {
    try {
      await publishReview(task, box, data);
    } finally {
      publishing.delete(k);
    }
  });
}

function verdictFrom(counts: Counts): ReviewState {
  const blocked = counts.blocking || counts.open_blocking || counts.qa === 'fail';
  return blocked ? 'changes' : 'approved';
}

function readThreads(box: string): Thread[] {
  try {
    const v = JSON.parse(readFileSync(join(box, 'threads.json'), 'utf8')) as unknown;
    return Array.isArray(v) ? (v as Thread[]) : [];
  } catch {
    return [];
  }
}

// review.json -> GitHub as the App; then recorded. Failures are reported in the thread. Exported for tests.
export async function publishReview(task: Task, box: string, data: Json): Promise<void> {
  const r = reviewOf(task);
  const ch = task.channel;
  const tts = task.thread_ts;
  const a = app();
  if (!a) {
    await chat.post(ch, tts, 'Not posted', { md: ':warning: The review is ready, but the GitHub App is not set up.' });
    return;
  }
  const head = r.head ?? ''; // the reviewed commit, not the PR's current head
  const f: Target = { repo: r.repo ?? '', number: r.number ?? 0, installation: r.installation ?? 0, url: r.url ?? '' };
  const findings = report.clean(data['findings']);
  const qa: Json = isRecord(data['qa']) ? data['qa'] : {};
  const mine = new Map(
    readThreads(box)
      .filter((th) => th.mine && !th.resolved)
      .map((th) => [th.id, th]),
  );
  const problems: string[] = [];
  let qaText = '';
  let qaUrl = '';
  const verdicts = Array.isArray(data['threads']) ? (data['threads'] as unknown[]) : [];
  const standing = [...(await settleThreads(a, f, head, verdicts, mine, problems)).values()];
  const held = standing.filter((s) => s === 'blocking').length;
  if (['pass', 'fail', 'partial'].includes(str(qa['verdict'])) && qa['report']) {
    const found = qaReport(box, qa['report']);
    if (found === null) problems.push('the QA report file is missing');
    else [qaUrl, qaText] = await postQa(a, f, box, found, problems);
  }
  const limitation = str(data['limitation'] ?? '')
    .trim()
    .slice(0, 500);
  const advised = Math.trunc(Number(data['advised']));
  if (r.plan && advised > 0) r.plan = { ...r.plan, advised };
  const extra = report.closing(findings, limitation, qa['verdict'], qaUrl, r.plan ? triage.modelsLine(r.plan) : '');
  let url = '';
  let files: report.FilePatch[] = []; // the commented files' diffs only: where comments can sit, and the excerpts
  const commented = new Set(findings.filter((x) => x.path).map((x) => x.path));
  try {
    if (commented.size)
      files = Object.entries(await pulls.patches(a, f, commented)).map(([path, patch]) => ({ path, patch }));
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    problems.push(`reading the commented files: ${error.message}`); // the findings still post, in the review's body
  }
  try {
    if (findings.length || limitation) {
      const [body, inline] = report.build(findings, files, r.repo ?? '', head, extra);
      url = await pulls.postReview(a, f, head, body, inline);
    } else if (!held) {
      await pulls.thumbsUp(a, f); // a non-blocking finding left open doesn't hold the PR back
    }
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    problems.push(`the review itself: ${error.message}`);
  }
  const summary = report.summary(findings, qa, standing);
  const link = url || qaUrl || (r.url ?? '');
  let note = `:white_check_mark: Review posted on [${r.id}](${link}) · ${summary}`;
  if (problems.length)
    note = `:warning: Review of [${r.id}](${r.url}) · ${summary} · trouble with ${problems.join('; ')}`;
  const counts: Counts = {
    findings: findings.length,
    blocking: findings.filter((x) => x.severity === 'blocking').length,
    open: standing.length,
    open_blocking: held,
    qa: str(qa['verdict'] ?? ''),
  };
  const detail = detailOf(r.repo ?? '', head, findings, files, qa, qaText, qaUrl, url);
  rmSync(join(box, '.token'), { force: true });
  const verdict = verdictFrom(counts);
  const said = summary + (problems.length ? ` · :warning: trouble with ${problems.join('; ')}` : '');
  const k = keyOf(task);
  Object.assign(r, { published: head, summary, url: link, counts, detail });
  task.closed = note;
  const e = entryOfTask(k);
  const rerun = rerunOf(k); // a re-run from the thread after its batch ended: closed here either way
  const asked = new Set(askers(e ?? {}).map((x) => x.user));
  if (e) {
    e.counts = counts;
    await finish(e, verdict, said, link);
  } else {
    const own = rerun ?? { id: r.id ?? '', url: r.url ?? '', title: r.title ?? '', task: k };
    await finish(own, verdict, said, link, [ch, tts]);
  }
  COMP.event('sent', `Review of ${r.id}: ${summary}`, { task: k, to: r.id ?? '', ok: !problems.length });
  await tellAuthor(r, verdict, link, asked);
  save();
}

// DM the PR's author, if the hub links their GitHub login to a chat person, once per reviewed commit (not when they
// asked for the review: they hear in their thread). Exported for tests.
export async function tellAuthor(
  r: Review,
  verdict: ReviewState,
  link: string,
  asked: ReadonlySet<string> = new Set(),
): Promise<void> {
  const author = r.author ?? '';
  const who = config.slackForGithub(author);
  state.authors_told ??= {};
  const told = state.authors_told;
  const mine = author.toLowerCase() === config.githubUser().trim().toLowerCase();
  if (!who || config.isOwner(who) || asked.has(who) || mine || config.dryRun() || told[r.id ?? ''] === r.head) return;
  told[r.id ?? ''] = r.head ?? '';
  save();
  const url = prUrl({ repo: r.repo ?? '', number: r.number ?? 0 }); // r.url is the review's by now
  const word = VERDICTS[verdict as Verdict][1].toLowerCase();
  let md = `:mag: ${NAME} reviewed your pull request [${short(r.id ?? '')}](${url}): ${word}`;
  md += ` · ${r.summary}${link !== url ? ` — [see the review](${link})` : ''}`;
  const name = chat.name(who);
  const title = `Review result for ${short(r.id ?? '')}`;
  let dm: string;
  try {
    dm = await chat.openDm(who);
  } catch (error) {
    log.warn('author DM failed:', who, errorText(error));
    COMP.event('sent', title, { to: name, detail: `${chat.APP()} refused the DM: ${errorText(error)}`, ok: false });
    return;
  }
  const ok = Boolean(await chat.post(dm, null, `${NAME} reviewed your pull request ${short(r.id ?? '')}`, { md }));
  const plain = `${VERDICTS[verdict as Verdict][1]} · ${r.summary}`;
  COMP.event('sent', title, { to: name, detail: ok ? plain : `${chat.APP()} did not take the message`, ok });
}

const MAX_SHOWN = 20; // findings in the hub's short review; GitHub has them all

// The short review the hub shows when a PR is opened: each finding with the few diff lines it sits on.
function detailOf(
  repo: string,
  head: string,
  findings: Finding[],
  files: report.FilePatch[],
  qa: Json,
  qaText: string,
  qaUrl: string,
  reviewUrl: string,
): Detail {
  const diff = new Map(files.map((x) => [x.path, x.patch]));
  return {
    findings: findings.slice(0, MAX_SHOWN).map((x) => ({
      title: x.title,
      severity: x.severity,
      lane: x.lane,
      path: x.path,
      line: x.line,
      start_line: x.start_line,
      body: trim(x.body, 500),
      link: x.path ? report.permalink(repo, head, x) : '',
      excerpt: report.excerpt(diff.get(x.path) ?? '', x.line, x.start_line),
    })),
    qa: { verdict: str(qa['verdict'] ?? ''), text: trim(qaText, 800), url: qaUrl },
    review_url: reviewUrl,
  };
}

// At most `limit` characters, cut after a sentence if one ends late enough, else between words. Exported for tests.
export function trim(text: string | null | undefined, limit: number): string {
  const t = (text ?? '').trim();
  if (t.length <= limit) return t;
  const cut = t.slice(0, limit - 2);
  const end = Math.max(...['. ', '.\n', '! ', '? '].map((c) => cut.lastIndexOf(c)));
  if (end > Math.floor(limit / 2)) return `${cut.slice(0, end + 1)} …`;
  const space = cut.search(/\s\S*$/);
  return `${space > -1 ? cut.slice(0, space) : cut} …`;
}

// Resolve or rewrite the companion's own earlier threads per the verdicts; returns the ones still open, with the
// severity each now has.
async function settleThreads(
  a: GitHub,
  f: Target,
  head: string,
  verdicts: unknown[],
  mine: Map<string, Thread>,
  problems: string[],
): Promise<Map<string, Severity>> {
  const standing = new Map(
    [...mine].map(([k, th]) => [k, report.severityOf(th.comments[0]?.body ?? '')] as [string, Severity]),
  );
  for (const th of verdicts) {
    if (!isRecord(th) || !mine.has(str(th['id']))) continue;
    const id = str(th['id']);
    const note = str(th['note'] ?? '')
      .trim()
      .slice(0, 1000);
    try {
      const first = mine.get(id)?.first_comment;
      if (th['action'] === 'fixed' || th['action'] === 'retract') {
        const lead = th['action'] === 'fixed' ? `Fixed in \`${head.slice(0, 7)}\`: ` : 'Retracting this: ';
        await pulls.closeThread(a, f, id, lead + note);
        standing.delete(id);
      } else if (th['action'] === 'update' && first) {
        const [found] = report.clean([th['finding'] ?? {}]);
        if (found) {
          await pulls.updateComment(a, f, first, `${report.header(found)}\n\n${found.body}`);
          standing.set(id, found.severity);
        }
      }
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      problems.push(`an earlier thread: ${error.message}`);
    }
  }
  return standing;
}

// The QA report's text, or null when the file is missing.
function qaReport(box: string, name: unknown): string | null {
  const path = join(box, basename(str(name)));
  if (!existsSync(path)) return null;
  const real = realpathSync(path);
  if (!statSync(real).isFile()) return null;
  return readFileSync(real, 'utf8');
}

// Post the QA report comment with its screenshots uploaded to the evidence repository; returns [url, body].
async function postQa(a: GitHub, f: Target, box: string, text: string, problems: string[]): Promise<[string, string]> {
  const local = readdirSync(box)
    .sort()
    .filter((n) => IMAGES.has(extname(n).toLowerCase()) && report.mentions(text, n));
  let urls: Record<string, string> = {};
  const evidence = config.evidenceRepo();
  if (local.length && !evidence) {
    problems.push(`${local.length} screenshots (no QA screenshots repository is set on the hub)`);
  } else if (local.length) {
    try {
      const folder = `${f.repo}/pr-${f.number}/run-${basename(box).split('-').at(-1)}`;
      urls = await pulls.uploadImages(
        a,
        evidence,
        f,
        local.map((n) => join(box, n)),
        folder,
      );
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      problems.push(`${local.length} screenshots (could not store them in ${evidence}: ${error.message})`);
    }
  }
  const body = report.qaBody(
    text,
    urls,
    local.filter((n) => !(n in urls)),
  );
  try {
    return [await pulls.qaComment(a, f, body), body];
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    problems.push(`the QA report: ${error.message}`);
    return ['', body];
  }
}

export function heartbeat(): GithubBeat {
  app();
  return { ...status, people: state.github_people?.list ?? [], repos: state.github_repos?.list ?? [] };
}

// --- the Python companion's queue ---------------------------------------------------------------------------------

const PythonQueued = z.object({
  id: z.string(),
  repo: z.string(),
  number: z.number().int(),
  origin: Origin.nullable().optional(),
});

// The first start after the Python companion: its review_queue row ([{id, repo, number, origin}], in order) becomes
// review jobs, joined to the open batch (an entry already there keeps its place); safe to run again. -> how many.
export async function migrateQueued(rows: unknown = COMP.storeAll()['review_queue']): Promise<number> {
  const queue: z.infer<typeof PythonQueued>[] = [];
  for (const row of Array.isArray(rows) ? (rows as unknown[]) : []) {
    const q = PythonQueued.safeParse(row);
    if (q.success) queue.push(q.data);
    else COMP.event('failed', 'A queued review could not be carried over', { detail: JSON.stringify(row), ok: false });
  }
  let n = 0;
  for (const q of queue) {
    const item: Queued = { id: q.id, repo: q.repo, number: q.number, origin: q.origin ?? null };
    const had = queuedEntry(q.id);
    const e = had ?? (await joinBatch(item, jobIdFor(item, 'python')));
    if (had) {
      had.job ??= jobIdFor(item, 'python');
      if (!origins.has(had.job)) origins.set(had.job, item.origin);
    }
    save();
    await enqueue(e);
    n += 1;
  }
  const entries = [...run()];
  for (const e of entries) {
    // a queued entry the Python queue had lost: it gets its job too
    if (!REVIEW.is(e.state, 'queued') || e.task || e.job) continue;
    e.job = jobIdFor({ ...dataOf(e, null), origin: null }, `lost-${batch()?.card ?? ''}`);
    save();
    await enqueue(e);
    n += 1;
  }
  if (rows !== undefined) COMP.storeDelete(['review_queue']);
  return n;
}
