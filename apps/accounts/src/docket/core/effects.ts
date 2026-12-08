// A run's effects outbox, done lane by lane in order (a `docket-effects` job per kick). Every effect is idempotent under
// its key, so one done again after a crash changes nothing: a message is T3's `message.dispatch` under ids from its key
// (T3 showing that message id means it is done), a chat start finds the chat a cut-off start made, a report carries its
// seq (the service ignores one it has), and the rest read the state first. A failed try is tried again later (RETRY_S,
// saved in the row so it outlives a restart), never in a loop here; a message or chat start T3 keeps refusing holds
// its run (stuck, its owner's Nudge sends it again under the same key), never fails it or opens another chat.
import { mkdirSync, rmSync } from 'node:fs';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { Effect } from 'effect';
import { CHAT_STAGES, HALT_CHECK_MS } from '@agentlab/core/docket-model';
import { haltOf, stageOf, stuckOf } from '../pipeline-machine.ts';
import { restoreTurn, saveTurn, turnStep } from '../turn-machine.ts';
import { NO_MODELS } from '@agentlab/platform/review/brief';
import { modelsLine } from '@agentlab/platform/review/triage';
import { effects, handovers, runs } from '../../db/index.ts';
import { seen, type ChatRuns } from '../chats.ts';
import type { Lane, Owed } from '../owed.ts';
import {
  branchOf,
  CI_WAITS,
  folder,
  holdText,
  planPrompt,
  reviewPrompt,
  type Loaded,
  type PipelineDeps,
} from '../pipeline.ts';
import { size as sizeReview } from '../review-plan.ts';
import {
  GitHubFailed,
  type DocketError,
  type DocketRefused,
  type LinkDown,
  type T3Refused,
  type T3Unreachable,
} from './errors.ts';
import { pulls } from '../../utils/github.ts';
import { prState } from './github.ts';
import { handled, set } from './log.ts';
import { fail } from './owner.ts';
import { Deps, GitHub, Jobs, Link, locked, nowS, T3, type Services } from './services.ts';
import { apply, loadWith, note, patch, withdrawReviews } from './store.ts';

export const RETRY_S = [5, 15, 30, 60, 90, 120]; // between an effect's tries: over 5 minutes, past a T3 restart

type Row = typeof effects.$inferSelect;
type Outcome = { done: true } | { retry: DocketError } | { later: number } | { dropped: true };
const DONE: Outcome = { done: true };
// what one effect's try can fail with: each becomes a later try (or, for a report Docket refused, done)
type Tried = T3Unreachable | T3Refused | LinkDown | DocketRefused | GitHubFailed;

// Does the run's effects in `lane` that are due, in order; the time (epoch ms) the next one is due, if one waits.
export function drain(runId: string, lane: Lane): Effect.Effect<number | undefined, never, Services> {
  return locked(
    `${runId}:${lane}`,
    Effect.gen(function* drain() {
      const d = yield* Deps;
      const jobs = yield* Jobs;
      for (;;) {
        const row = d.db
          .select()
          .from(effects)
          .where(and(eq(effects.runId, runId), eq(effects.lane, lane), eq(effects.state, 'pending')))
          .orderBy(asc(effects.id))
          .limit(1)
          .get();
        if (!row) return undefined;
        const now = yield* nowS;
        if (row.due > now) return row.due * 1000;
        const outcome = yield* performOne(runId, row);
        const said = Object.keys(outcome)[0] ?? '';
        yield* set({ effect: { kind: row.effect.effect, key: row.key, lane, try: row.tries + 1, outcome: said } });
        if ('done' in outcome) put(d, row, { state: 'done', why: '' });
        else if ('dropped' in outcome) put(d, row, { state: 'dropped' });
        else if ('later' in outcome) put(d, row, { due: now + outcome.later });
        else yield* failed(row, outcome.retry);
        yield* jobs.kick(runId);
      }
    }),
  );
}

function put(d: PipelineDeps, row: Row, change: Partial<Row>): void {
  d.db.update(effects).set(change).where(eq(effects.id, row.id)).run();
}

// A try that failed: tried again after RETRY_S; out of tries, a chat's message or start holds its run until its owner's
// Nudge. Reports, GitHub and the run's own steps are tried on and on (the card says why).
function failed(row: Row, error: DocketError): Effect.Effect<void, never, Services> {
  return Effect.gen(function* failed() {
    const d = yield* Deps;
    const now = yield* nowS;
    const tries = row.tries + 1;
    const wait = RETRY_S[Math.min(tries - 1, RETRY_S.length - 1)] ?? 120;
    const holds = row.lane === 't3' && tries > RETRY_S.length && holdsRun(row.effect);
    put(d, row, { tries, why: error.why, ...(holds ? { state: 'held' } : { due: now + wait }) });
    yield* handled(error, holds ? 'held: its owner nudges it' : `tried again in ${wait} s`);
    if (row.effect.effect === 'report') return;
    const said = `T3 did not take the ${WHAT[row.effect.effect]}: ${error.why}`;
    const run = loadWith(d, row.runId);
    if (!run) return;
    if (!holds) {
      if (!stuckOf(run.snapshot)) yield* note(row.runId, { detail: `${said} (try ${tries}, again in ${wait} s)` });
      return;
    }
    const text = holdText('refused', stageOf(run.snapshot), d.stallS, said);
    yield* apply(
      row.runId,
      { type: 'stalled', why: 'refused' },
      { detail: text, ask: { kind: 'stalled', text } },
      (f) => {
        f.note = text.slice(0, 300);
      },
    );
  });
}

const WHAT: Record<Owed['effect'], string> = {
  startPlan: 'new chat',
  goAhead: 'go-ahead',
  planChange: 'plan change',
  answer: 'answer',
  split: 'split',
  prReady: 'ready PR',
  startReview: 'review',
  findings: 'findings',
  sendBack: 'missing steps',
  remind: 'reminder',
  carryOn: 'carry-on',
  nudge: 'nudge',
  haltChats: 'stop',
  withdrawReview: 'withdrawal',
  merge: 'merge',
  report: 'report',
};

function holdsRun(owed: Owed): boolean {
  return 'to' in owed || owed.effect === 'startPlan' || owed.effect === 'startReview';
}

// Whether the run still wants the effect: one for a stage or attempt it left is dropped, never done late.
function wanted(run: Loaded, row: Row): boolean {
  const owed = row.effect;
  const stage = stageOf(run.snapshot);
  const attempt = row.key.includes(`-a${run.snapshot.context.attempt}-`);
  switch (owed.effect) {
    case 'report':
    case 'split':
    case 'withdrawReview':
      return true;
    case 'haltChats':
      return haltOf(run.snapshot) === 'requesting';
    case 'startPlan':
      return attempt && stage === 'planning';
    case 'startReview':
      return attempt && stage === 'reviewing';
    case 'prReady':
      return attempt && stage === 'pr_open';
    case 'merge':
      return attempt && stage === 'merging';
    case 'goAhead':
    case 'planChange':
    case 'answer':
    case 'findings':
    case 'sendBack':
    case 'remind':
    case 'carryOn':
    case 'nudge':
      return attempt && CHAT_STAGES.includes(stage);
  }
}

function performOne(runId: string, row: Row): Effect.Effect<Outcome, never, Services> {
  return Effect.gen(function* performOne() {
    const run = loadWith(yield* Deps, runId);
    if (!run || !wanted(run, row)) return { dropped: true } as const;
    const owed = row.effect;
    const work: Effect.Effect<Outcome, Tried, Services> = (() => {
      switch (owed.effect) {
        case 'report':
          return report(row);
        case 'split':
          return split(runId, run);
        case 'withdrawReview':
          return withdrawReviews(runId).pipe(Effect.as(DONE));
        case 'haltChats':
          return haltChats(runId, run);
        case 'startPlan':
          return startPlan(runId, run, row);
        case 'startReview':
          return startReview(runId, run, row);
        case 'prReady':
          return prReady(runId, run);
        case 'merge':
          return merge(runId, run);
        case 'goAhead':
        case 'planChange':
        case 'answer':
        case 'findings':
        case 'sendBack':
        case 'remind':
        case 'carryOn':
        case 'nudge':
          return message(row);
      }
    })();
    return yield* work.pipe(
      Effect.catchTag('DocketRefused', (e: DocketRefused) =>
        // a move the service will not take: kept in the log, the next report goes on
        handled(e, 'refused by Docket: done').pipe(Effect.as(DONE)),
      ),
      Effect.catch((e: Exclude<Tried, DocketRefused>) => Effect.succeed<Outcome>({ retry: e })),
    );
  });
}

function report(row: Row): Effect.Effect<Outcome, LinkDown | DocketRefused, Link> {
  return Effect.gen(function* report() {
    if (row.effect.effect !== 'report') return DONE;
    const link = yield* Link;
    yield* link.report(row.effect.report);
    return DONE;
  });
}

// A message into the run's chat, once: done when T3 has it (sent before a crash, or now).
function message(row: Row): Effect.Effect<Outcome, T3Unreachable | T3Refused, T3> {
  return Effect.gen(function* message() {
    const owed = row.effect as Owed & { to?: string; text?: string };
    if (!owed.to || !owed.text) return { dropped: true } as const;
    const t3 = yield* T3;
    if ((yield* t3.landed([row.key])).has(row.key)) return DONE;
    yield* t3.message(owed.to, owed.text, row.key);
    return DONE;
  });
}

function startPlan(runId: string, run: Loaded, row: Row): Effect.Effect<Outcome, T3Unreachable | T3Refused, Services> {
  return Effect.gen(function* startPlan() {
    if (run.facts.thread) return DONE;
    const d = yield* Deps;
    const t3 = yield* T3;
    const dir = folder(d, runId);
    yield* Effect.sync(() => {
      if (row.tries === 0) rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
    });
    let prompt = planPrompt(d, runId, run.dispatch, run.facts, d.role(run.dispatch.companion));
    const attempt = run.snapshot.context.attempt;
    if (attempt > 1)
      prompt += `\n\nThis is attempt ${attempt}: the last one stopped at "${run.facts.note || 'a stop'}".`;
    const title = `${run.dispatch.issue.identifier} ${run.dispatch.issue.title}`;
    const project = `${d.ctx.env.workspace}/${run.facts.project}`;
    const branch = branchOf(run.dispatch);
    const thread = yield* t3.start({
      project,
      title,
      prompt,
      model: { kind: 'tier', tier: d.modelSettings().uses.docket },
      tree: { branch },
      key: { key: row.key, since: row.at },
    });
    yield* set({ chat: { thread, purpose: 'work' } });
    yield* patch(runId, (f) => {
      f.thread = thread;
      f.branch = branch; // kept: a later rename or retitle of the issue must not move its work to another branch
    }).pipe(Effect.ignore);
    return DONE;
  });
}

// The companion's finished review of the PR at the head it has now (by this run or an earlier one of the issue): a
// review of an unchanged PR says nothing new, so its verdict is kept instead of handing the PR over again.
function keptReview(facts: Loaded['facts']) {
  return Effect.gen(function* keptReview() {
    const d = yield* Deps;
    const pr = facts.pr;
    const at = yield* prState(facts).pipe(Effect.orElseSucceed(() => undefined));
    if (!pr || !at?.head) return undefined;
    return d.db
      .select()
      .from(handovers)
      .where(
        and(
          eq(handovers.repo, pr.repo),
          eq(handovers.number, pr.number),
          eq(handovers.head, at.head),
          eq(handovers.state, 'done'),
          inArray(handovers.verdict, ['approve', 'changes']),
        ),
      )
      .orderBy(desc(handovers.answered))
      .get();
  });
}

// The review: handed to the companion (made once per round), or the agent's own review chat, which looks again after
// a fix when its owner did not stop it, else a new one (a review chat keeps nothing worth keeping).
function startReview(
  runId: string,
  run: Loaded,
  row: Row,
): Effect.Effect<Outcome, T3Unreachable | T3Refused, Services> {
  return Effect.gen(function* startReview() {
    const d = yield* Deps;
    const t3 = yield* T3;
    const now = yield* nowS;
    const ctx = run.snapshot.context;
    const pr = run.facts.pr;
    if (pr && d.hasBot() && run.facts.reviewBy !== 'agent') {
      const id = `${runId}-a${ctx.attempt}-r${ctx.rounds}-review`;
      const kept = yield* keptReview(run.facts);
      const answer = kept && {
        state: 'done' as const,
        verdict: kept.verdict,
        summary: kept.summary,
        url: kept.url,
        head: kept.head,
        taker: kept.taker,
        taken: now,
        answered: now,
      };
      d.db
        .insert(handovers)
        .values({ id, runId, kind: 'review', repo: pr.repo, number: pr.number, state: 'open', created: now, ...answer })
        .onConflictDoNothing()
        .run();
      if (kept)
        yield* note(runId, { detail: `Unchanged since its review at ${kept.head.slice(0, 12)}: that verdict holds` });
      yield* patch(runId, (f) => {
        f.reviewBy = 'companion';
      }).pipe(Effect.ignore);
      return DONE;
    }
    yield* Effect.sync(() => {
      rmSync(`${folder(d, runId)}/review.json`, { force: true });
    });
    const again = ctx.rounds > 0 && run.facts.reviewThread;
    if (again) {
      const turn = yield* t3.turn(again);
      // its owner stopped it, or it is gone: a new review chat, never a message into the stopped one
      if (turn.state !== 'owner_stopped' && !turn.gone) {
        const key = `${row.key}-again`;
        const models = (yield* t3.tiers)?.tiers ?? NO_MODELS;
        const text = `The author pushed fixes. Review the pull request again. ${reviewPrompt(d, runId, run.dispatch, run.facts, models)}`;
        if (!(yield* t3.landed([key])).has(key)) yield* t3.message(again, text, key);
        yield* patch(runId, (f) => {
          f.reviewBy = 'agent';
          const before = restoreTurn(f.turns[again]);
          f.turns[again] = saveTurn(turnStep(before, { type: 'owe', key }) ?? before);
        }).pipe(Effect.ignore);
        return DONE;
      }
    }
    const tiers = (yield* t3.tiers)?.tiers;
    const reviews = d.modelSettings().uses.reviews;
    const plan =
      pr && tiers
        ? yield* Effect.tryPromise(() => sizeReview((args) => d.gh(args), d.rung, pr, reviews)).pipe(
            Effect.orElseSucceed(() => null),
          )
        : null;
    if (plan) yield* note(runId, { detail: modelsLine(plan), ...(pr ? { pr } : {}) });
    const title = `Review ${run.dispatch.issue.identifier} ${pr ? `${pr.repo}#${pr.number}` : ''}`;
    const thread = yield* t3.start({
      project: `${d.ctx.env.workspace}/${run.facts.project}`,
      title,
      prompt: reviewPrompt(d, runId, run.dispatch, { ...run.facts, reviewPlan: plan }, tiers ?? NO_MODELS),
      ...(plan?.reviewer ? { model: { kind: 'tier', tier: plan.reviewer.model, effort: plan.reviewer.effort } } : {}),
      // a checkout of the PR's branch to run its tests in, on a branch of its own
      tree: {
        branch: `${run.facts.branch || branchOf(run.dispatch)}-review-${Math.trunc(row.at)}`,
        base: run.facts.branch || branchOf(run.dispatch),
      },
      key: { key: row.key, since: row.at },
    });
    yield* set({ chat: { thread, purpose: 'review' } });
    yield* patch(runId, (f) => {
      Object.assign(f, { reviewThread: thread, reviewBy: 'agent', reviewPlan: plan });
    }).pipe(Effect.ignore);
    return DONE;
  });
}

function prReady(runId: string, run: Loaded): Effect.Effect<Outcome, GitHubFailed, Services> {
  return Effect.gen(function* prReady() {
    const pr = run.facts.pr;
    if (pr && (yield* prState(run.facts))?.draft !== false) {
      const github = yield* GitHub;
      const r = yield* github.gh(pulls.ready(pr)); // out of draft: the review starts
      if (r.code && (yield* prState(run.facts))?.draft !== false) {
        return yield* Effect.fail(GitHubFailed.of(`gh pr ready: ${r.out.slice(0, 200)}`));
      }
    }
    yield* apply(runId, { type: 'review_started' });
    return DONE;
  });
}

export interface ReadChat {
  name: string;
  thread: string;
  runs: ChatRuns;
}

// The run's chats as T3 shows them; one a later run of the issue went back to is that run's, not this one's to stop.
export function chatsOf(runId: string, run: Loaded): Effect.Effect<ReadChat[], T3Unreachable, Deps | T3> {
  return Effect.gen(function* chatsOf() {
    const d = yield* Deps;
    const t3 = yield* T3;
    const chats = [
      { name: 'the chat', thread: run.facts.thread },
      { name: 'the review chat', thread: run.facts.reviewThread },
    ].filter((c) => c.thread && !reused(d, runId, c.thread));
    const out: ReadChat[] = [];
    for (const c of chats) out.push({ ...c, runs: yield* t3.runs(c.thread) });
    return out;
  });
}

function reused(d: PipelineDeps, runId: string, thread: string): boolean {
  const over = new Set(['stopping', 'stopped', 'failed', 'merged']);
  return d.db
    .select({ runId: runs.runId, stage: runs.stage, facts: runs.facts })
    .from(runs)
    .all()
    .some((r) => r.runId !== runId && !over.has(r.stage) && (r.facts as { thread?: string }).thread === thread);
}

// T3's stop for each of the run's chats a read shows running (none: they are settled), as one fact for its machine.
function haltChats(runId: string, run: Loaded): Effect.Effect<Outcome, T3Unreachable, Services> {
  return Effect.gen(function* haltChats() {
    const t3 = yield* T3;
    const read = yield* chatsOf(runId, run);
    const going = read.filter((c) => c.runs.going.length);
    const saw = (list: typeof read) => list.map((c) => seen(c.name, c.thread, c.runs)).join('; ');
    const detail = { detail: run.facts.ended };
    if (!going.length) {
      yield* apply(runId, { type: 'chats_settled', why: saw(read) || 'the run started no T3 chat' }, detail);
      return DONE;
    }
    const refused: string[] = [];
    for (const c of going) {
      yield* t3
        .interrupt(c.thread)
        .pipe(Effect.catch((e: T3Unreachable | T3Refused) => Effect.sync(() => refused.push(`${c.name}: ${e.why}`))));
    }
    if (refused.length) {
      yield* apply(runId, { type: 'interrupt_failed', why: refused.join('; ') }, detail);
      return DONE;
    }
    const now = yield* nowS;
    const why = `T3 took the stop for ${going.map((c) => c.name).join(' and ')}`;
    yield* apply(runId, { type: 'interrupt_sent', why }, detail, (f) => {
      f.haltReadAt = now + HALT_CHECK_MS[0] / 1000;
    });
    return DONE;
  });
}

// A merge after the owner's yes (or the low-risk rule): as the owner, through this agent's own GitHub sign-in, only
// once CI is green (a running CI is waited for, an hour at most).
function merge(runId: string, run: Loaded): Effect.Effect<Outcome, GitHubFailed, Services> {
  return Effect.gen(function* merge() {
    const pr = run.facts.pr;
    if (!pr) {
      yield* fail(runId, 'Nothing to merge: the run has no pull request.');
      return DONE;
    }
    const link = pr.url || `${pr.repo}#${pr.number}`;
    const merged = (detail: string) =>
      apply(runId, { type: 'merged' }, { detail }, (f) => {
        f.note = '';
      }).pipe(Effect.as(DONE));
    const refused = (said: string, ci?: typeof run.facts.ci) =>
      apply(runId, { type: 'merge_failed' }, { detail: said }, (f) => {
        f.note = said;
        if (ci) f.ci = ci;
      }).pipe(Effect.as(DONE));
    const now = yield* prState(run.facts);
    if (now?.state === 'MERGED') return yield* merged('merged on GitHub');
    if (now?.ci === 'running' && run.facts.mergeLooks < CI_WAITS) {
      yield* patch(runId, (f) => {
        f.mergeLooks += 1;
      }).pipe(Effect.ignore);
      return { later: 60 } as const;
    }
    if (now?.ci === 'failing' || now?.ci === 'running') {
      const why = now.ci === 'failing' ? 'failing' : 'still running after an hour';
      return yield* refused(`Not merged: CI is ${why}. Merge it on GitHub once it is green (${link}).`, now.ci);
    }
    const head = run.facts.review.head;
    if (!head) return yield* refused(`Ready to merge: merge it on GitHub (${link}). No reviewed commit to pin it to.`);
    if (now && now.head && now.head !== head) {
      return yield* refused(
        `Not merged: ${link} has commits pushed after its review (${head.slice(0, 12)}). Review it again or merge it on GitHub.`,
      );
    }
    const github = yield* GitHub;
    const r = yield* github.gh(pulls.merge(pr, head));
    if (r.code) {
      if ((yield* prState(run.facts))?.state === 'MERGED') return yield* merged('merged on GitHub');
      // no right to merge (the GitHub sign-in can't), or GitHub refused: the owner merges, the run follows
      return yield* refused(
        `Ready to merge: merge it on GitHub (${link}). The agent could not: ${r.out.slice(0, 160)}`,
      );
    }
    return yield* merged(`${pr.repo}#${pr.number} merged`);
  });
}

// The later parts of a plan the owner OK'd become sub-issues of the run's issue, each with its steps.
function split(runId: string, run: Loaded): Effect.Effect<Outcome, LinkDown | DocketRefused, Services> {
  return Effect.gen(function* split() {
    if (run.facts.subIssues.length) return DONE;
    const later = run.facts.parts.slice(1);
    if (!later.length) return DONE;
    const parts = later.map((p, i) => ({
      key: `${runId}-part-${i + 2}`,
      title: p.title,
      body:
        `Part ${i + 2} of ${run.dispatch.issue.identifier}'s plan (approved with it):\n` +
        p.steps.map((n) => `${n}. ${run.facts.plan[n - 1] ?? ''}`).join('\n'),
    }));
    const link = yield* Link;
    const made = yield* link.split({ runId, parts });
    yield* note(runId, { detail: `Split: ${made.issues.join(', ')} hold the later parts of the plan.` }, (f) => {
      f.subIssues = made.issues;
    });
    return DONE;
  });
}

// The pending effects of every run (a restart left them): each run's lanes are kicked once.
export function pendingRuns(d: PipelineDeps): { runId: string; lane: Lane }[] {
  return d.db
    .select({ runId: effects.runId, lane: effects.lane })
    .from(effects)
    .where(eq(effects.state, 'pending'))
    .groupBy(effects.runId, effects.lane)
    .all();
}
