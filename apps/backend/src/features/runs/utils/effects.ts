// A run's effects outbox, done lane by lane in order (a `docket-effects` job per kick). Every effect is idempotent under
// its key, so one done again after a crash changes nothing: a message is T3's `message.dispatch` under ids from its key
// (T3 showing that message id means it is done), a chat start finds the chat a cut-off start made, a report carries its
// seq (the service ignores one it has), and the rest read the state first. A failed try is tried again later (RETRY_MS,
// saved in the row so it outlives a restart), never in a loop here; a message or chat start T3 keeps refusing holds
// its run (stuck, its owner's Nudge sends it again under the same key), never fails it or opens another chat.
import { Effect } from 'effect';
import { CHAT_STAGES, HALT_CHECK_MS } from '@agentlab/core/docket-model';
import { askOf, haltOf, stageOf, stuckOf, type Effect as Owes } from '@/features/runs/machine.ts';
import { restoreTurn, saveTurn, turnStep } from '@/features/runs/turn.machine.ts';
import { clipWords } from '@agentlab/core/text-rules';
import { modelsLine } from '@agentlab/platform/review/triage';
import { sized } from './review.ts';
import { RunsFolderService } from '@/features/runs/folder.service.ts';
import { RunsRepository, type EffectRow } from '@/features/runs/repository.ts';
import { seen } from '@/core/utils/chat-runs.ts';
import { briefs } from '@/features/briefs/index.ts';
import { ChatsRepository, DOCKET_GROUP, joinGroup, joinReviews, type ChatRuns } from '@/features/chats/index.ts';
import type { Lane, Owed, Sent } from './owed.ts';
import {
  boardless,
  branchOf,
  CI_WAITS,
  folder,
  holdText,
  isOver,
  mergedDetail,
  metByMerge,
  openCriteria,
  planPrompt,
  planTier,
  reviewId,
  reviewPrompt,
  type Brief,
  type Loaded,
} from './pipeline.ts';
import { ReviewsService } from '@/features/reviews/index.ts';
import {
  GitHubFailed,
  type DocketError,
  type DocketRefused,
  type IssueGone,
  type LinkDown,
  type T3Refused,
  type T3Unreachable,
} from '@/features/runs/errors.ts';
import { pulls } from '@/features/github/index.ts';
import { handled, set } from './log.ts';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { fail } from './owner-events.ts';
import { ownerTalk } from './talk.ts';
import { issueOf } from './issue.ts';
import { commentKey, keysOf, ownerComments, requirements } from './comments.ts';
import { selectionOf, type Tier } from '@agentlab/core/models';
import type { Climb } from './facts.ts';
import { Deps, GitHub, Jobs, Link, locked, nowMs, prState, T3, type Services } from '@/features/runs/utils/services.ts';
import { apply, bindingOf, load, note, noteUnlocked, patch, resumableReport, withdrawReviews } from './moves.ts';

export const RETRY_MS = [5_000, 15_000, 30_000, 60_000, 90_000, 120_000]; // between an effect's tries: over 5 minutes, past a T3 restart

// a followed run's card: asked again after 10 s, doubling to 10 minutes; hourly of a Docket from before the call
export const FILE_RETRY_MS = 10 * SECOND_MS;
const FILE_MAX_MS = 10 * MINUTE_MS;
export const FILE_OLD_MS = HOUR_MS;
export const FILE_GIVE_UP_MS = 7 * DAY_MS; // of a run over this long

type Row = EffectRow;
type Outcome = { done: true } | { retry: DocketError } | { later: number /* ms */ } | { dropped: true };
const DONE: Outcome = { done: true };
// what one effect's try can fail with: each becomes a later try (or, for a report Docket refused, done)
type Tried = T3Unreachable | T3Refused | LinkDown | DocketRefused | GitHubFailed;

// Does the run's effects in `lane` that are due, in order; the time (epoch ms) the next one is due, if one waits.
export function drain(runId: string, lane: Lane): Effect.Effect<number | undefined, never, Services> {
  return locked(
    `${runId}:${lane}`,
    Effect.gen(function* drain() {
      const repo = yield* RunsRepository;
      const jobs = yield* Jobs;
      for (;;) {
        const row = yield* repo.nextOwed(runId, lane);
        if (!row) return undefined;
        const now = yield* nowMs;
        if (row.dueMs > now) return row.dueMs;
        const outcome = yield* performOne(runId, row);
        const said = Object.keys(outcome)[0] ?? '';
        yield* set({ effect: { kind: row.effect.effect, key: row.key, lane, try: row.tries + 1, outcome: said } });
        if ('done' in outcome) yield* repo.putOwed(row.id, { state: 'done', why: '' });
        else if ('dropped' in outcome) yield* repo.putOwed(row.id, { state: 'dropped' });
        else if ('later' in outcome) yield* repo.putOwed(row.id, { dueMs: now + outcome.later });
        else yield* failed(row, outcome.retry);
        yield* jobs.kick(runId);
      }
    }),
  );
}

// A try that failed: tried again after RETRY_MS; out of tries, a chat's message or start holds its run until its owner's
// Nudge. Reports, GitHub and the run's own steps are tried on and on (the card says why).
function failed(row: Row, error: DocketError): Effect.Effect<void, never, Services> {
  return Effect.gen(function* failed() {
    const d = yield* Deps;
    const now = yield* nowMs;
    const tries = row.tries + 1;
    const wait =
      row.effect.effect === 'file'
        ? Math.min(FILE_RETRY_MS * 2 ** Math.min(tries - 1, 10), FILE_MAX_MS)
        : (RETRY_MS[Math.min(tries - 1, RETRY_MS.length - 1)] ?? 120 * SECOND_MS);
    const waitS = wait / SECOND_MS;
    // a Docket that does not answer holds nothing: its tries go on until it does
    const elsewhere = error._tag === 'LinkDown' || error._tag === 'GitHubFailed';
    const holds = row.lane === 't3' && tries > RETRY_MS.length && holdsRun(row.effect) && !elsewhere;
    yield* (yield* RunsRepository).putOwed(row.id, {
      tries,
      why: error.why,
      ...(holds ? { state: 'held' } : { dueMs: now + wait }),
    });
    yield* handled(error, holds ? 'held: its owner nudges it' : `tried again in ${waitS} s`);
    // neither is something the run's card could be told of
    if (row.effect.effect === 'report' || row.effect.effect === 'file') return;
    const said =
      row.lane === 't3' && error._tag === 'LinkDown'
        ? `Docket did not give the issue for the ${WHAT[row.effect.effect]}: ${error.why}`
        : `${error._tag === 'GitHubFailed' ? 'GitHub did not answer for' : 'T3 did not take'} the ${WHAT[row.effect.effect]}: ${error.why}`;
    const run = yield* load(row.runId);
    if (!run) return;
    if (!holds) {
      if (!stuckOf(run.snapshot)) yield* note(row.runId, { detail: `${said} (try ${tries}, again in ${waitS} s)` });
      return;
    }
    const text = holdText('refused', stageOf(run.snapshot), d.stallMs, said);
    yield* apply(
      row.runId,
      { type: 'stalled', why: 'refused' },
      { detail: text, ask: { kind: 'stalled', text } },
      (f) => {
        f.note = clipWords(text, 300);
      },
    );
  });
}

const WHAT: Record<Owed['effect'], string> = {
  startPlan: 'new chat',
  goAhead: 'go-ahead',
  planChange: 'plan change',
  stronger: 'model change',
  answer: 'answer',
  steer: 'comment',
  split: 'split',
  prReady: 'ready PR',
  startReview: 'review',
  findings: 'findings',
  finish: 'what is left',
  sendBack: 'missing steps',
  remind: 'reminder',
  carryOn: 'carry-on',
  nudge: 'nudge',
  haltChats: 'stop',
  withdrawReview: 'withdrawal',
  endReview: 'end of the review',
  merge: 'merge',
  report: 'report',
  file: 'card',
};

// a comment T3 keeps refusing is tried on: the run it was made on may have no stage that can be held
function holdsRun(owed: Owed): boolean {
  return owed.effect !== 'steer' && ('to' in owed || owed.effect === 'startPlan' || owed.effect === 'startReview');
}

// the stages past the hand-over, where the owner's comment still reaches the work chat
const HANDED: ReadonlySet<string> = new Set(['pr_open', 'merge_ok', 'merging']);

// Whether the run still wants the effect: one for a stage or attempt it left is dropped, never done late.
function wanted(run: Loaded, row: Row): boolean {
  const owed = row.effect;
  const stage = stageOf(run.snapshot);
  const attempt = row.key.includes(`-a${run.snapshot.context.attempt}-`);
  switch (owed.effect) {
    case 'report':
    case 'split':
    case 'withdrawReview':
    case 'endReview':
    case 'file': // also of a run that is over, so its card ends in its true state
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
    case 'steer':
      return attempt && (CHAT_STAGES.includes(stage) || HANDED.has(stage));
    case 'goAhead':
    case 'planChange':
    case 'stronger':
    case 'answer':
    case 'findings':
    case 'finish':
    case 'sendBack':
    case 'remind':
    case 'carryOn':
    case 'nudge':
      return attempt && CHAT_STAGES.includes(stage);
  }
}

function performOne(runId: string, row: Row): Effect.Effect<Outcome, never, Services> {
  return Effect.gen(function* performOne() {
    const run = yield* load(runId);
    if (!run || !wanted(run, row)) return { dropped: true } as const;
    const owed = row.effect;
    const work: Effect.Effect<Outcome, Tried | IssueGone, Services> = (() => {
      switch (owed.effect) {
        case 'report':
          return report(run, row);
        case 'file':
          return file(runId, run);
        case 'split':
          return split(runId, run);
        case 'withdrawReview':
          return withdrawReviews(runId).pipe(Effect.as(DONE));
        case 'endReview':
          return endReview(runId, run);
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
        case 'stronger':
        case 'answer':
        case 'steer':
        case 'findings':
        case 'finish':
        case 'sendBack':
        case 'remind':
        case 'carryOn':
        case 'nudge':
          return message(runId, run, row);
      }
    })();
    return yield* work.pipe(
      Effect.catchTag('DocketRefused', (e: DocketRefused) =>
        // a move the service will not take: kept in the log, the next report goes on
        handled(e, 'refused by Docket: done').pipe(Effect.as(DONE)),
      ),
      Effect.catchTag('IssueGone', (e: IssueGone) =>
        // nothing can be tried again for an issue Docket has not got: the run fails, and a start brings the issue again
        handled(e, 'the run fails').pipe(
          Effect.andThen(fail(runId, 'Docket has no issue to give for this run: start the card again.')),
          Effect.as(DONE),
        ),
      ),
      Effect.catch((e: Exclude<Tried, DocketRefused>) => Effect.succeed<Outcome>({ retry: e })),
    );
  });
}

const OVER = new Set<string>(['merged', 'done', 'failed', 'stopped']);

function report(run: Loaded, row: Row): Effect.Effect<Outcome, LinkDown | DocketRefused, Link | T3> {
  return Effect.gen(function* report() {
    if (row.effect.effect !== 'report') return DONE;
    if (!boardless(run.dispatch)) yield* (yield* Link).report(row.effect.report);
    // a run that is over (its chats halted, if it had to halt them) has its chats out of the owner's active list, each once
    // T3 shows no run of it going; T3 unsettles one for a next message (a run resumed, a question to it)
    const { stage, halt } = row.effect.report;
    if (OVER.has(stage) && (!halt || halt.state === 'halted')) {
      const t3 = yield* T3;
      for (const thread of new Set([run.chats.work, run.chats.plan, run.chats.review])) {
        if (thread) yield* t3.settled(thread, 0).pipe(Effect.andThen(t3.settle(thread)), Effect.ignore);
      }
    }
    return DONE;
  });
}

// A followed run's issue: asked of Docket until it answers, then the run takes it and says where it stands now.
function file(runId: string, run: Loaded): Effect.Effect<Outcome, LinkDown | T3Unreachable, Services> {
  return Effect.gen(function* file() {
    const repo = yield* RunsRepository;
    const { issue } = run.dispatch;
    let card: Brief | undefined;
    // one with a card already (Docket's own Resume brought it) only has to tell where it stands
    if (boardless(run.dispatch) && 'title' in issue) {
      const updated = (yield* repo.row(runId))?.updatedMs ?? 0;
      if (isOver(stageOf(run.snapshot)) && (yield* nowMs) - updated > FILE_GIVE_UP_MS) return DONE;
      const got = yield* (yield* Link).file({ runId, title: issue.title, body: issue.body });
      if (got === 'gone') return DONE;
      if (got === 'old') return { later: FILE_OLD_MS };
      card = got;
    }
    yield* locked(runId, carded(runId, card));
    return DONE;
  });
}

function carded(runId: string, card: Brief | undefined): Effect.Effect<void, never, Services> {
  return Effect.gen(function* carded() {
    const run = yield* load(runId);
    if (!run) return;
    if (card && boardless(run.dispatch)) {
      run.dispatch = { ...run.dispatch, issue: card };
      yield* (yield* RunsRepository).save(runId, { dispatch: run.dispatch }, bindingOf(run, yield* nowMs));
    }
    const stage = stageOf(run.snapshot);
    const kind = askOf(run.snapshot);
    const { facts } = run;
    const ends = stage === 'stopping' || stage === 'stopped' || stage === 'failed';
    yield* noteUnlocked(runId, {
      caughtUp: true,
      detail: facts.ended || `attempt ${run.snapshot.context.attempt}`,
      ...(facts.picked && { picked: facts.picked }),
      ...(kind && { ask: { kind, text: facts.asked } }),
      ...(ends ? yield* resumableReport(runId, run) : {}),
    });
  });
}

type Message = Owes & Sent; // a machine effect that is a message into a chat

// The messages that ask the chat for more than it has handed over.
const NEW_WORK = new Set<string>(['goAhead', 'planChange', 'answer', 'findings', 'finish']);

// A message into the run's chat, once: done when T3 has it (sent before a crash, or now).
function message(
  runId: string,
  run: Loaded,
  row: Row,
): Effect.Effect<Outcome, T3Unreachable | T3Refused | LinkDown | IssueGone, Services> {
  return Effect.gen(function* message() {
    const owed = row.effect as Message;
    if (!owed.to || !owed.text) return { dropped: true } as const;
    const t3 = yield* T3;
    if ((yield* t3.landed([row.key])).has(row.key)) return DONE;
    // what the chat handed over before this message is not its answer to it
    if (NEW_WORK.has(row.effect.effect)) {
      yield* (yield* RunsFolderService).remove(`${folder(yield* Deps, runId)}/card.json`);
    }
    const text = owed.composed ? owed.text : yield* composed(runId, run, row, owed);
    yield* t3.message(owed.to, text, row.key);
    return DONE;
  });
}

// What is only known as it goes out, saved with the row so every try sends the same words: its chat switched to the
// model it is to run on, and the owner's comments it has not been told.
function composed(
  runId: string,
  run: Loaded,
  row: Row,
  owed: Message,
): Effect.Effect<string, T3Unreachable | LinkDown | IssueGone, Services> {
  return Effect.gen(function* composed() {
    const switched = owed.tier ? yield* switchModel(owed.to ?? '', owed.tier) : undefined;
    // the go-ahead and a plan sent back wait for Docket: the comments that shaped them must be in; others go without
    const must = row.effect.effect === 'goAhead' || row.effect.effect === 'planChange';
    const read = issueOf(runId, run.dispatch).pipe(Effect.map(ownerComments));
    const comments = yield* must ? read : read.pipe(Effect.orElseSucceed((): ReturnType<typeof ownerComments> => []));
    const untold = comments.filter((c) => !run.facts.told.includes(commentKey(c.id, c.body)));
    const parts = [
      owed.climb ? modelLine(switched, owed.climb) : '',
      owed.text ?? '',
      requirements(untold, 'The owner commented on the issue since you were last told: meet these too.'),
    ];
    const text = parts.filter(Boolean).join('\n\n');
    const after = yield* patch(runId, (f) => {
      f.told = [...f.told, ...keysOf(untold)];
      if (owed.tier && switched?.done) f.tier = owed.tier;
      if (owed.climb) {
        const stage = stageOf(run.snapshot);
        const attempt = run.snapshot.context.attempt;
        f.climbs = [...f.climbs, { ...owed.climb, attempt, stage, switched: switched?.done === true }].slice(-20);
      }
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (switched && !switched.done) {
      yield* note(runId, { detail: `The model could not be changed (${switched.why}): carrying on with it.` });
    }
    if (after) yield* (yield* RunsRepository).putOwed(row.id, { effect: { ...owed, text, composed: true } });
    return text;
  });
}

function modelLine(switched: Switched | undefined, climb: Climb): string {
  if (!switched?.done) {
    return `You asked for a stronger model, but it could not be changed (${switched?.why ?? 'unknown'}): carry on with this one.`;
  }
  const asked = climb.by === 'chat' ? 'as you asked' : climb.why;
  return `You are on ${climb.to === 'deep' ? 'the strongest' : 'a stronger'} model now (${asked}).`;
}

interface Switched {
  done: boolean;
  why: string;
}

// The chat's next turns run on `tier` (the same chat, with all it knows). T3 refusing it is not a failure of the run.
function switchModel(thread: string, tier: Tier): Effect.Effect<Switched, T3Unreachable, Services> {
  return Effect.gen(function* switchModel() {
    const d = yield* Deps;
    const t3 = yield* T3;
    if (!d.modelSettings().enabled) return { done: false, why: 'Token efficiency mode is off' };
    const selection = selectionOf(yield* t3.tiers, tier);
    if (!selection) return { done: false, why: 'T3 reports no model' };
    return yield* t3.configure(thread, selection).pipe(
      Effect.as({ done: true, why: '' }),
      Effect.catchTag('T3Refused', (e: T3Refused) => Effect.succeed({ done: false, why: e.why })),
    );
  });
}

function startPlan(
  runId: string,
  run: Loaded,
  row: Row,
): Effect.Effect<Outcome, T3Unreachable | T3Refused | LinkDown | IssueGone, Services> {
  return Effect.gen(function* startPlan() {
    if (run.chats.work) return DONE;
    const d = yield* Deps;
    const t3 = yield* T3;
    const dir = folder(d, runId);
    const folders = yield* RunsFolderService;
    if (row.tries === 0) yield* folders.clear(dir);
    yield* folders.make(dir);
    const issue = yield* issueOf(runId, run.dispatch);
    let prompt = planPrompt(d, runId, issue, run.facts, d.role(run.dispatch.companion), run.dispatch.followed);
    const attempt = run.snapshot.context.attempt;
    if (attempt > 1) prompt += briefs.attempt(attempt, run.facts.note || 'a stop');
    const title = `${issue.identifier} ${issue.title}`;
    const project = `${d.ctx.env.workspace}/${run.facts.project}`;
    const branch = run.facts.branch || branchOf(issue);
    // kept before the chat starts: a try after a cut-off start finds the same branch, whatever the issue is called then
    if (!run.facts.branch) {
      yield* patch(runId, (f) => {
        f.branch = branch;
      }).pipe(Effect.ignore);
    }
    const thread = yield* t3.start({
      project,
      title,
      prompt,
      model: { kind: 'tier', tier: planTier(d) },
      tree: { branch },
      key: { key: row.key, since: row.atMs },
    });
    yield* set({ chat: { thread, purpose: 'work' } });
    yield* patch(runId, (f, chats) => {
      chats.work = thread;
      f.branch = branch; // kept: a later rename or retitle of the issue must not move its work to another branch
      f.told = keysOf(ownerComments(issue)); // the prompt holds them
      f.criteriaAsked = run.dispatch.followed === undefined; // and asks for "done_when"
      f.tier = d.modelSettings().enabled ? planTier(d) : ''; // a new chat, on the planning tier
    }).pipe(Effect.ignore);
    // a followed run's chats are grouped by what follows it
    if (run.dispatch.followed === undefined)
      yield* joinGroup(t3, thread, yield* (yield* ChatsRepository).docket(), DOCKET_GROUP);
    return DONE;
  });
}

// The companion's finished review of the PR at the head it has now (by this run or an earlier one of the issue): a
// review of an unchanged PR says nothing new, so its verdict is kept instead of handing the PR over again.
function keptReview(facts: Loaded['facts']) {
  return Effect.gen(function* keptReview() {
    const pr = facts.pr;
    const at = yield* prState(facts).pipe(Effect.orElseSucceed(() => undefined));
    if (!pr || !at?.head) return undefined;
    return yield* (yield* ReviewsService).reviewedAt(pr.repo, pr.number, at.head);
  });
}

// The review: handed to the companion (made once per round), or the agent's own review chat, which looks again after
// a fix when its owner did not stop it, else a new one (a review chat keeps nothing worth keeping).
function startReview(
  runId: string,
  run: Loaded,
  row: Row,
): Effect.Effect<Outcome, T3Unreachable | T3Refused | LinkDown | IssueGone | GitHubFailed, Services> {
  return Effect.gen(function* startReview() {
    const d = yield* Deps;
    const t3 = yield* T3;
    const now = yield* nowMs;
    const ctx = run.snapshot.context;
    const pr = run.facts.pr;
    // read before the reviewer is told, and kept by a later try of this effect (its message may be in already)
    if (run.facts.reviewStart.key !== row.key) {
      const head = (yield* prState(run.facts))?.head ?? '';
      yield* patch(runId, (f) => {
        f.reviewStart = { key: row.key, head };
      }).pipe(Effect.ignore);
    }
    const reviews = yield* ReviewsService;
    const id = reviewId(runId, ctx);
    // each review is the companion's first; the agent's own chat does only the one the companion refused or was late for
    if (pr && d.hasBot() && (yield* reviews.get(id))?.state !== 'refused') {
      const kept = yield* keptReview(run.facts);
      yield* reviews.handOver(
        { id, runId, kind: 'review', repo: pr.repo, number: pr.number, state: 'open', createdMs: now },
        kept,
        now,
      );
      if (kept)
        yield* note(runId, { detail: `Unchanged since its review at ${kept.head.slice(0, 12)}: that verdict holds` });
      yield* patch(runId, (f) => {
        f.reviewBy = 'companion';
      }).pipe(Effect.ignore);
      return DONE;
    }
    yield* (yield* RunsFolderService).remove(`${folder(d, runId)}/review.json`);
    const issue = yield* issueOf(runId, run.dispatch);
    const again = ctx.reviews > 0 && run.chats.review;
    if (again) {
      const turn = yield* t3.turn(again);
      // its owner stopped it, or it is gone: a new review chat, never a message into the stopped one
      if (turn.state !== 'owner_stopped' && !turn.gone) {
        const key = `${row.key}-again`;
        const { models } = yield* sized(null);
        const text = `The author pushed new commits. Review the pull request again. ${reviewPrompt(d, runId, issue, run.facts, models, run.dispatch.followed)}`;
        if (!(yield* t3.landed([key])).has(key)) yield* t3.message(again, text, key);
        yield* patch(runId, (f) => {
          f.reviewBy = 'agent';
          const before = restoreTurn(f.turns[again]);
          f.turns[again] = saveTurn(turnStep(before, { type: 'owe', key }) ?? before);
        }).pipe(Effect.ignore);
        return DONE;
      }
    }
    const { plan, models } = yield* sized(pr);
    if (plan) yield* note(runId, { detail: modelsLine(plan), ...(pr ? { pr } : {}) });
    const title = `Review ${issue.identifier} ${pr ? `${pr.repo}#${pr.number}` : ''}`;
    const thread = yield* t3.start({
      project: `${d.ctx.env.workspace}/${run.facts.project}`,
      title,
      prompt: reviewPrompt(d, runId, issue, { ...run.facts, reviewPlan: plan }, models, run.dispatch.followed),
      ...(plan?.reviewer ? { model: { kind: 'tier', tier: plan.reviewer.model, effort: plan.reviewer.effort } } : {}),
      // a checkout of the PR's branch to run its tests in, on a branch of its own
      tree: {
        branch: `${run.facts.branch || branchOf(issue)}-review-${Math.trunc(row.atMs / 1000)}`,
        base: run.facts.branch || branchOf(issue),
      },
      key: { key: row.key, since: row.atMs },
    });
    yield* set({ chat: { thread, purpose: 'review' } });
    yield* patch(runId, (f, chats) => {
      chats.review = thread;
      Object.assign(f, { reviewBy: 'agent', reviewPlan: plan });
    }).pipe(Effect.ignore);
    yield* joinReviews(t3, thread, yield* (yield* ChatsRepository).reviews());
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

// The run's chats as T3 shows them (one a later run went back to is bound to that run: not this one's to stop).
export function chatsOf(run: Loaded): Effect.Effect<ReadChat[], T3Unreachable, T3> {
  return Effect.gen(function* chatsOf() {
    const t3 = yield* T3;
    const chats = [
      { name: 'the chat', thread: run.chats.work },
      { name: 'the review chat', thread: run.chats.review },
    ];
    const out: ReadChat[] = [];
    for (const c of chats) {
      if (c.thread) out.push({ ...c, runs: yield* t3.runs(c.thread) });
    }
    return out;
  });
}

// T3's stop for each of the run's chats a read shows running (none: they are settled), as one fact for its machine.
// The review its owner's word made stale: the companion's hand-over is withdrawn, the agent's own review chat stopped.
function endReview(runId: string, run: Loaded): Effect.Effect<Outcome, T3Unreachable, Services> {
  return Effect.gen(function* endReview() {
    yield* withdrawReviews(runId);
    const review = run.chats.review;
    if (!review) return DONE;
    const t3 = yield* T3;
    if ((yield* t3.runs(review)).going.length)
      yield* t3.interrupt(review).pipe(Effect.catchTag('T3Refused', () => Effect.void));
    return DONE;
  });
}

function haltChats(runId: string, run: Loaded): Effect.Effect<Outcome, T3Unreachable, Services> {
  return Effect.gen(function* haltChats() {
    const t3 = yield* T3;
    const read = yield* chatsOf(run);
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
    const now = yield* nowMs;
    const why = `T3 took the stop for ${going.map((c) => c.name).join(' and ')}`;
    yield* apply(runId, { type: 'interrupt_sent', why }, detail, (f) => {
      f.haltReadMs = now + HALT_CHECK_MS[0];
    });
    return DONE;
  });
}

// A merge after the owner's yes (or the low-risk rule): as the owner, through this agent's own GitHub sign-in, only
// once CI is green (a running CI is waited for, an hour at most).
function merge(runId: string, run: Loaded): Effect.Effect<Outcome, GitHubFailed | T3Unreachable, Services> {
  return Effect.gen(function* merge() {
    const pr = run.facts.pr;
    if (!pr) {
      yield* fail(runId, 'Nothing to merge: the run has no pull request.');
      return DONE;
    }
    const link = pr.url || `${pr.repo}#${pr.number}`;
    const merged = (words: string) =>
      apply(
        runId,
        { type: 'merged', open: openCriteria(run.facts).length > 0 },
        { detail: mergedDetail(run.facts, words) },
        (f) => {
          f.note = '';
          metByMerge(f);
        },
      ).pipe(Effect.as(DONE));
    const refused = (said: string, ci?: typeof run.facts.ci) =>
      apply(runId, { type: 'merge_failed' }, { detail: said }, (f) => {
        f.note = said;
        if (ci) f.ci = ci;
      }).pipe(Effect.as(DONE));
    const now = yield* prState(run.facts);
    if (now?.state === 'MERGED') return yield* merged('merged on GitHub');
    const talk = yield* ownerTalk(runId, run);
    if (talk === 'changed') return DONE;
    if (talk === 'busy') return { later: (yield* Deps).pollMs } as const; // the run's tick says it waits
    if (now?.ci === 'running' && run.facts.mergeLooks < CI_WAITS) {
      yield* patch(runId, (f) => {
        f.mergeLooks += 1;
      }).pipe(Effect.ignore);
      return { later: MINUTE_MS } as const;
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
export function pendingRuns(): Effect.Effect<{ runId: string; lane: Lane }[], never, RunsRepository> {
  return Effect.gen(function* pendingRuns() {
    return yield* (yield* RunsRepository).pendingLanes();
  });
}
