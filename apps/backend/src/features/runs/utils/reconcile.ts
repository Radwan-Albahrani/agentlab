// A Docket run's reconciler: one `docket-tick` job at a time per run reads what T3's database, the run's hand-over
// files, its companion hand-over and GitHub show, turns it into the machines' events (its chat's turn, then the run)
// and applies them. It never waits on anything: it says when it wants to look again. A restart anywhere is a tick
// that comes later; it reads the same rows and decides the same. A read that fails (T3 restarting, GitHub down) is a
// look again soon, never a move.
import { join } from 'node:path';
import { Effect } from 'effect';
import { OFFLINE_GIVE_UP_MS, OFFLINE_LIMIT_MS } from '@agentlab/core/passing';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { network, networkError } from '@/core/utils/network.ts';
import { CONTINUES, haltOf, needsOk, stageOf, stuckOf, type PipelineEvent } from '@/features/runs/machine.ts';
import { askedStronger, coveredBy, readMet, readPlan, readReview, readWork } from './handoff.ts';
import { follow, observed, restoreTurn, saveTurn } from '@/features/runs/turn.machine.ts';
import { ASK_MAX } from '@agentlab/core/docket-link';
import { longWaitNote, waitedLong, waitingWords, type Waiting } from '@agentlab/core/bridge';
import { repoFolder } from '@agentlab/core/docket-repo';
import { HALT_CHECK_MS, RUN_TEXT, type RunWait, type Stage } from '@agentlab/core/docket-model';
import { clipWords } from '@agentlab/core/text-rules';
import { ladderLine } from '@agentlab/platform/review/triage';
import { RunsFolderService } from '@/features/runs/folder.service.ts';
import { RunsRepository } from '@/features/runs/repository.ts';
import { readJsonLoose } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import { seen } from '@/core/utils/chat-runs.ts';
import { handoverOver, ReviewsService, type Sign } from '@/features/reviews/index.ts';
import {
  canClimb,
  chatOf,
  climbTo,
  sizeLine,
  folder,
  CI_WAITS,
  holdText,
  lowRisk,
  mergedDetail,
  metByMerge,
  openCriteria,
  planText,
  resumeTo,
  reviewId,
  RESTART_GRACE_MS,
  risky,
  type Change,
  type Brief,
  type Dispatch,
  type Facts,
  type Loaded,
  type PipelineDeps,
  type Report,
} from './pipeline.ts';
import { pick } from '@/features/workspace/index.ts';
import { chatsOf } from './effects.ts';
import type { GitHubFailed, IssueGone, LinkDown, T3Unreachable } from '@/features/runs/errors.ts';
import { issueOf } from './issue.ts';
import { handled, set } from './log.ts';
import type { FailedCheck, PullState } from '@/features/github/index.ts';
import { fail } from './owner-events.ts';
import { handedNow, ownerTalk } from './talk.ts';
import { earlier } from './resume.ts';
import { Deps, locked, nowMs, prState, T3, type Link, type Services } from '@/features/runs/utils/services.ts';
import { apply, load, note, patch } from './moves.ts';

export const HELD_LOOK_MS = 60_000; // a held run looks for its chat running again this often (a cheap read)
const OWNER_LOOK_MS = 5 * 60_000; // a run waiting on its owner's answer looks again this often (their call kicks it)
const MERGE_LOOK_MS = 60_000; // a PR waiting to merge is looked at this often
const MERGE_WAITS = 'The merge waits until your chat is done with what you said.';
const PERSON_WAIT = { why: 'person', until: 0, ahead: 0 } as const; // its failing checks wait for someone
const PR_LOOK_MS = 60_000; // a run's PR is looked at this often for a merge on GitHub
const REVIEW_STOPPED_TEXT =
  'You stopped the review, so Docket left it alone. Nudge it to have it reviewed again, or stop the run.';

type Look = Effect.Effect<number | undefined, T3Unreachable | GitHubFailed | LinkDown, Services>;

// One look at the run; when to look again (ms from now), or undefined when nothing will change without its owner.
export function tick(runId: string): Effect.Effect<number | undefined, never, Services> {
  return locked(
    `tick:${runId}`,
    Effect.gen(function* tick() {
      const d = yield* Deps;
      const run = yield* load(runId);
      if (!run) return undefined;
      yield* set({
        run: { id: runId, attempt: run.snapshot.context.attempt },
        issue: { key: run.dispatch.issue.identifier },
        stage: { from: stageOf(run.snapshot) },
      });
      const next = yield* ticked(d, runId, run).pipe(
        Effect.catch((e: T3Unreachable | GitHubFailed | LinkDown) =>
          handled(e, 'looks again soon').pipe(Effect.as(d.pollMs)),
        ),
      );
      yield* set({ next: { inMs: next ?? null } });
      return next;
    }),
  );
}

// Every look of an open run with a pull request: merged on GitHub, by anyone, it ends as merged whatever it was at,
// asking or held. Read at most every PR_LOOK_MS unless `now`; a GitHub that does not answer changes nothing.
function lookAtPr(runId: string, run: Loaded, now = false): Effect.Effect<PullState | undefined, never, Services> {
  return Effect.gen(function* lookAtPr() {
    const at = yield* nowMs;
    if (!run.facts.pr || !run.snapshot.can({ type: 'merged' })) return undefined;
    if (!now && at - run.facts.prLookedMs < PR_LOOK_MS) return undefined;
    const pr = yield* prState(run.facts).pipe(Effect.orElseSucceed(() => undefined));
    yield* patch(runId, (f) => {
      f.prLookedMs = at;
    }).pipe(Effect.ignore);
    if (pr?.state === 'MERGED') {
      const over: Change = (f) => {
        Object.assign(f, { note: '', holding: '', talk: false, wait: '', waitOn: '' });
        metByMerge(f);
      };
      const open = openCriteria(run.facts).length > 0;
      const detail = mergedDetail(run.facts, 'merged on GitHub');
      yield* apply(runId, { type: 'merged', open }, { detail }, over, stageOf(run.snapshot));
    }
    return pr;
  });
}

function ticked(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* ticked() {
    const stage = stageOf(run.snapshot);
    const pr = yield* lookAtPr(runId, run, stage === 'merge_ok');
    if (pr?.state === 'MERGED') return d.pollMs;
    switch (stage) {
      case 'queued':
        return yield* queued(d, runId, run);
      case 'planning':
      case 'working':
      case 'fixing':
      case 'reviewing':
      case 'finishing':
        return yield* chatStage(d, runId, run);
      case 'pr_open': // its prReady effect moves it on
        yield* ownerTalk(runId, run);
        return d.pollMs;
      case 'merge_ok':
        return yield* mergeOk(d, runId, run, pr);
      case 'merging':
        return yield* merging(d, runId, run);
      case 'plan_ok':
        return OWNER_LOOK_MS;
      case 'blocked':
        return yield* blocked(d, runId, run);
      case 'stopping':
      case 'failed':
        return yield* halting(d, runId, run);
      case 'stopped':
      case 'merged':
      case 'done':
        return undefined;
    }
  });
}

// --- blocked ---------------------------------------------------------------------------------------------------------

// Its owner was asked, but the chat may go on without the answer (its background work woke it, its owner wrote in it):
// once a turn since handed its file over, the run goes back to where it asked and reads it.
function blocked(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* blocked() {
    const thread = run.chats.work;
    if (!thread || !Object.keys(handedFile(d, runId, 'card.json')).length) return HELD_LOOK_MS;
    const saw = yield* (yield* T3).turn(thread);
    if (saw.state !== 'finished' || saw.run === run.facts.read[thread]) return HELD_LOOK_MS;
    const change: Change = (f) => {
      f.note = '';
    };
    yield* apply(runId, { type: 'went_on' }, { detail: 'the chat went on by itself' }, change, 'blocked');
    return d.pollMs;
  });
}

// --- queued ----------------------------------------------------------------------------------------------------------

function queued(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* queued() {
    const now = yield* nowMs;
    const until = yield* Effect.promise(() => d.pausedUntil());
    if (until !== undefined && until > now) {
      yield* queuedWait(runId, run, { why: 'usage', until, ahead: 0 });
      return Math.min(until - now, 5 * MINUTE_MS); // the limit may lift early
    }
    const back = yield* earlier(runId, run.dispatch);
    if (back) {
      const to = resumeTo(back);
      const facts = back.facts;
      const words = {
        plan: 'its plan, for your OK',
        work: 'the work',
        review: 'its review',
        finish: 'what is left after the merge',
      }[to];
      yield* apply(
        runId,
        { type: 'resumed', to },
        {
          detail: `Back in the chat that holds its plan, to ${words}`,
          picked: facts.picked,
          ask: { kind: 'plan', text: planText(facts, sizeLine(d, facts)) },
        },
        (f, chats) => {
          const { project, picked, plan: steps, parts, risk, reasons, touches, noPr, start } = facts;
          Object.assign(f, { project, picked, plan: steps, parts, risk, reasons, touches, noPr, start, resumed: true });
          const { criteriaAsked, doneWhen } = facts;
          Object.assign(f, { criteriaAsked, doneWhen });
          const { objections, told, size, build, tier, climbs } = facts; // what its chat was told and runs on
          Object.assign(f, { objections, told, size, build, tier, climbs });
          Object.assign(f, { approved: back.approved, turns: {}, holding: '' });
          Object.assign(chats, { work: back.thread, plan: '' }); // its plan is in the chat it went back to
          f.branch = facts.branch; // its chat's worktree stays on it, whatever the issue is called now
          if (to === 'review') Object.assign(f, { pr: facts.pr, handed: 'complete' });
          if (to === 'finish') Object.assign(f, { pr: facts.pr, handed: 'complete', merged: true });
        },
        'queued',
      );
      return d.pollMs;
    }
    if (run.dispatch.resume) {
      yield* fail(runId, 'Nothing to resume: the chat that held its plan is gone. Start it instead.');
      return undefined;
    }
    const found = yield* projectOf(d, runId, run.dispatch).pipe(
      Effect.catchTag('IssueGone', () =>
        Effect.succeed({ error: 'Docket has no issue to give for this run: start the card again.' }),
      ),
    );
    if ('error' in found) {
      yield* fail(runId, found.error);
      return undefined;
    }
    yield* apply(
      runId,
      { type: 'begin' },
      { picked: found.why },
      (f) => {
        Object.assign(f, { project: found.folder, picked: found.why, note: '', plan: [], parts: [], approved: false });
        Object.assign(f, { holding: '', pr: null, noPr: false, result: '', start: '' }); // a new plan has no end yet
        Object.assign(f, { criteriaAsked: false, doneWhen: [], merged: false, finished: false });
      },
      'queued',
    );
    return d.pollMs;
  });
}

// What holds a chat stage, told to Docket on its own so the stage's detail and ask stay, and cleared once it lifts: a
// usage limit on the agent (its work, fix or review chat, or the companion's; `until` its reset, epoch ms), or where
// the companion's review is.
function stageWait(runId: string, run: Loaded, wait: RunWait | null): Effect.Effect<void, never, Services> {
  const stage = stageOf(run.snapshot);
  const r = wait?.review;
  const words = r ? `review ${r.state} ${r.ahead} ${r.since} ${r.words}` : `usage ${wait?.until}`;
  const key = wait ? `${stage} ${words}` : '';
  if (run.facts.wait === key) return Effect.void;
  const clear = (f: Facts) => {
    f.wait = key;
  };
  // a wait another stage told, cleared on Docket by the move on, needs no report of its own
  if (!key && !run.facts.wait.startsWith(`${stage} `)) return patch(runId, clear).pipe(Effect.ignore);
  return note(runId, { wait }, clear);
}

const usage = (limit: number | undefined): RunWait | null =>
  limit === undefined ? null : { why: 'usage', until: limit, ahead: 0 };

export const SIGN_FRESH_MS = 10 * MINUTE_MS; // an older sign of life from the companion says nothing

// The companion's review as its latest sign has it, when that is still fresh.
function reviewWait(sign: Sign | null, now: number): RunWait | null {
  if (!sign || now - sign.at > SIGN_FRESH_MS) return null;
  const { at: _at, ...review } = sign;
  return { why: 'review', until: 0, ahead: review.ahead, review };
}

// A chat that waits for something: its card says for what, once, its stall watch holds, and a long wait is told once.
function waits(runId: string, run: Loaded, waiting: Waiting | null): Effect.Effect<void, never, Services> {
  return Effect.gen(function* waits() {
    if (!waiting) {
      if (run.facts.waitOn) {
        yield* patch(runId, (f) => {
          f.waitOn = '';
        }).pipe(Effect.ignore);
      }
      return;
    }
    const now = yield* nowMs;
    const long = waitedLong(waiting, now);
    const key = `${waiting.kind} ${waiting.label}${long ? ' long' : ''}`;
    const active = (f: Facts) => {
      f.activeMs = now;
      f.waitOn = key;
    };
    if (run.facts.waitOn === key) return yield* patch(runId, active).pipe(Effect.ignore);
    const words = waitingWords(waiting);
    const detail = long ? longWaitNote(waiting) : words.charAt(0).toUpperCase() + words.slice(1);
    yield* note(runId, { detail }, active);
  });
}

// A queued run's wait, told to Docket each time it changes.
function queuedWait(runId: string, run: Loaded, wait: RunWait): Effect.Effect<void, never, Services> {
  const key = `${wait.why} ${wait.until} ${wait.ahead}`;
  if (run.facts.wait === key) return Effect.void;
  return note(runId, { detail: `attempt ${run.snapshot.context.attempt}`, wait }, (f) => {
    f.wait = key;
  });
}

// The workspace folder the run works in: the one the board's (or the issue's project's) repository names, else the
// agent's pick and why (repos.ts); an error, for the run's failure, when there is none. The pick reads the issue from
// Docket, and a Docket that does not answer fails with LinkDown (the run stays queued and looks again).
export function projectOf(
  d: PipelineDeps,
  runId: string,
  dispatch: Dispatch,
): Effect.Effect<{ folder: string; why: string } | { error: string }, LinkDown | IssueGone, RunsRepository | Link> {
  return Effect.gen(function* projectOf() {
    const history = yield* (yield* RunsRepository).projectsOnBoard(runId, dispatch.issue.board.id);
    const issue = dispatch.settings.repo ? undefined : yield* issueOf(runId, dispatch);
    return yield* Effect.promise(() => projectIn(d, dispatch, history, issue));
  });
}

async function projectIn(
  d: PipelineDeps,
  dispatch: Dispatch,
  history: string[],
  issue: Brief | undefined, // none when the settings name the repository
): Promise<{ folder: string; why: string } | { error: string }> {
  const repos = await d.workspace.repos();
  const where = d.ctx.env.workspace;
  const listed = repos.map((r) => r.folder).join(', ') || 'none';
  const set = dispatch.settings.repo ?? '';
  if (set) {
    const found = repoFolder(set, repos);
    if (found) return { folder: found, why: '' };
    return {
      error: `The repository set for it, ${set}, is not in ${where} (there: ${listed}). Clone it there or change the setting.`,
    };
  }
  const hints = (dispatch as Partial<Dispatch>).hints ?? { comments: [], links: [] }; // none on a run from before them
  const picked = issue && (await pick(d.workspace, (prompt) => d.ask(prompt), { issue, hints, history }));
  if (picked) return picked;
  return {
    error: `Couldn't tell which repository this is for (in ${where}: ${listed}). Name a file or the repository in the issue, or set the board's repository.`,
  };
}

// --- a chat stage ----------------------------------------------------------------------------------------------------

function chatStage(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* chatStage() {
    const stage = stageOf(run.snapshot);
    const now = yield* nowMs;
    const until = yield* Effect.promise(() => d.pausedUntil());
    const limit = until !== undefined && until > now ? until : undefined;
    const byCompanion = stage === 'reviewing' && run.facts.reviewBy === 'companion' && !run.facts.holding;
    if (!byCompanion) yield* stageWait(runId, run, usage(limit)); // its companion review says its own
    // the review goes on while the owner only talks to the work chat
    if (stage === 'reviewing' && (yield* ownerTalk(runId, run)) === 'changed') return d.pollMs;
    if (stage === 'reviewing' && run.facts.holding) return yield* holding(d, runId, run);
    if (stage === 'reviewing' && run.facts.reviewBy === 'companion')
      return yield* companionReview(d, runId, run, limit);
    const thread = chatOf(run);
    if (!thread) return d.pollMs; // its chat's start is owed
    const t3 = yield* T3;
    const before = restoreTurn(run.facts.turns[thread]);
    const key = before.context.key;
    // before the turn: a message that is in has its own turn in what is read next
    const landed = before.value === 'owed' && key !== '' && (yield* t3.landed([key])).has(key);
    const saw = yield* t3.turn(thread);
    // a cut that may be a restart whose new start T3 has not written yet: wait for T3 to come back
    const restarted = yield* t3.restarted;
    if (d.ctx.t3.endedBy(saw, restarted, now) === 'unsure') return d.pollMs;
    const turn = follow(before, observed(before, { state: saw.state, run: saw.run, landed, gone: saw.gone !== '' }));
    yield* set({ chat: { thread }, turn: { state: String(turn.value), run: turn.context.run } });
    if (turn !== before) {
      yield* patch(runId, (f) => {
        f.turns[thread] = saveTurn(turn);
      }).pipe(Effect.ignore);
    }
    const ctx = run.snapshot.context;
    const stuck = stuckOf(run.snapshot);
    const event = (e: PipelineEvent, report: Report = {}, change?: Change) => apply(runId, e, report, change, stage);
    const hold = (why: 'owner' | 'gone', said: string) =>
      Effect.gen(function* hold() {
        // a chat stopped because its PR was merged asks nothing
        if ((yield* lookAtPr(runId, run, true))?.state === 'MERGED') return;
        const text = holdText(why, stage, d.stallMs);
        yield* event({ type: 'stalled', why }, { detail: text, ask: { kind: 'stalled', text } }, (f) => {
          f.note = said;
        });
      });

    if (turn.value === 'gone') {
      if (!stuck) yield* hold('gone', 'the chat was archived or deleted in T3');
      return run.facts.pr ? HELD_LOOK_MS : undefined; // its PR may still be merged
    }
    const unread = run.facts.read[thread] !== turn.context.run;
    const ranSince = (turn.value === 'finished' || turn.value === 'failed') && unread;
    const fileThere = unread && Object.keys(handedFile(d, runId, fileOf(stage))).length > 0;
    if (stuck) {
      // held: the chat moved by itself (its owner wrote in it, a limit's resume), ran a turn since, or handed its file
      // over, and the run follows it sending nothing; a held message T3 refused waits for the owner's Nudge
      const heldMs = run.facts.heldMs;
      const going = ctx.hold === 'quiet' ? saw.activity > heldMs : ctx.hold !== 'refused' && turn.value === 'running';
      const ranSinceHeld = ranSince && saw.ended > heldMs;
      if (ctx.hold !== 'refused' && (going || ranSinceHeld || fileThere)) {
        yield* event({ type: 'released' }, { detail: 'the chat went on by itself' }, (f) => {
          f.note = '';
          f.activeMs = now;
        });
        return d.pollMs;
      }
      return HELD_LOOK_MS;
    }
    if (fileThere && (turn.value === 'owner_stopped' || turn.value === 'cut')) {
      // it handed over before the stop or the cut: read like any other (the completion guard checks it is whole)
      yield* handedOver(d, runId, run, thread, turn.context.run, saw.worktree);
      return d.pollMs;
    }
    if (turn.value === 'owner_stopped') {
      // final: the run holds and sends nothing until its owner's Nudge or Resume
      yield* hold('owner', 'the owner stopped the chat');
      return HELD_LOOK_MS;
    }
    if (turn.value === 'cut') {
      // T3 continues a turn its restart cut by itself, mostly: the run says carry on only after its grace
      if (now < restarted + RESTART_GRACE_MS) return d.pollMs;
      if (ctx.continues < CONTINUES) {
        yield* event({ type: 'cut' }, { detail: 'T3 restarted in the middle of the turn: told it to carry on' });
        return d.pollMs;
      }
      // cut again and again: its owner decides
      const text = holdText('restart', stage, d.stallMs);
      yield* event({ type: 'cut' }, { detail: text, ask: { kind: 'stalled', text } }, (f) => {
        f.note = 'T3 restarts kept cutting the chat';
      });
      return HELD_LOOK_MS;
    }
    // it ended its turn to wait for something that wakes it: nothing is missing yet, and its quiet time does not run
    const waiting =
      fileThere || ['question', 'limit', 'restart'].includes(saw.waiting?.kind ?? '') ? null : saw.waiting;
    yield* waits(runId, run, waiting);
    if (waiting) return d.pollMs;
    if (ranSince && turn.value === 'failed' && !fileThere) {
      // a turn a lost connection cut: the agent's waits say "continue" once it is back, so nothing is missing yet
      const failed = yield* t3.runs(thread);
      if (networkError(failed.error) && now - failed.ended < OFFLINE_LIMIT_MS) {
        const online = yield* Effect.promise(() => network.online());
        const seenBack = run.facts.cut.run === turn.context.run ? run.facts.cut.backMs : 0;
        const backMs = online ? seenBack || now : 0;
        if (!online || now - backMs < OFFLINE_GIVE_UP_MS) {
          yield* patch(runId, (f) => {
            f.cut = { run: turn.context.run, backMs };
            f.activeMs = now;
          }).pipe(Effect.ignore);
          return d.pollMs;
        }
      }
    }
    if (ranSince) {
      yield* handedOver(d, runId, run, thread, turn.context.run, saw.worktree);
      return d.pollMs;
    }
    // the stall watch: a chat that runs (or waits for a message the run owes it) but shows nothing for stallMs
    if (turn.value === 'running' || turn.value === 'owed' || turn.value === 'idle') {
      if (limit !== undefined) {
        yield* patch(runId, (f) => {
          f.activeMs = Math.max(f.activeMs, limit); // a chat the limit stopped goes on after the reset
        }).pipe(Effect.ignore);
        return d.pollMs;
      }
      if (now - Math.max(run.facts.activeMs, saw.activity) >= d.stallMs) {
        if (!(yield* Effect.promise(() => network.online()))) {
          yield* patch(runId, (f) => {
            f.activeMs = now; // time offline is no quiet time
          }).pipe(Effect.ignore);
          return d.pollMs;
        }
        const text = holdText('quiet', stage, d.stallMs);
        const chat = stage === 'reviewing' ? 'the review chat' : 'the chat';
        yield* event({ type: 'stalled', why: 'quiet' }, { detail: text, ask: { kind: 'stalled', text } }, (f) => {
          f.note = `${chat} went quiet`;
        });
        return HELD_LOOK_MS;
      }
    }
    return d.pollMs;
  });
}

function fileOf(stage: Stage): string {
  return stage === 'reviewing' ? 'review.json' : 'card.json';
}

function handedFile(d: PipelineDeps, runId: string, name: string): Record<string, unknown> {
  const got = readJsonLoose(join(folder(d, runId), name));
  return isRecord(got) ? got : {};
}

// The chat's turn finished: what it handed over moves the run (a question, the plan, the work, the fixes, the
// verdict), or it is sent back or reminded, then the owner asked. Read once per settled run of the chat.
function handedOver(
  d: PipelineDeps,
  runId: string,
  run: Loaded,
  thread: string,
  turnRun: string,
  worktree: string,
): Effect.Effect<void, GitHubFailed, Services> {
  return Effect.gen(function* handedOver() {
    const stage = stageOf(run.snapshot);
    const name = fileOf(stage);
    const got = handedFile(d, runId, name);
    const read = (f: Facts) => {
      f.read[thread] = turnRun;
    };
    const event = (e: PipelineEvent, report: Report = {}, change?: Change) =>
      apply(
        runId,
        e,
        report,
        (f, chats) => {
          read(f);
          change?.(f, chats);
        },
        stage,
      );
    const what = {
      planning: 'its plan',
      working: 'its work',
      fixing: 'its fixes',
      reviewing: 'its verdict',
      finishing: 'what was left',
    }[stage as 'planning'];
    const missing = {
      detail: `The chat ended without handing over ${what}: reminded it`,
      ask: { kind: 'question' as const, text: `The chat ended without handing over ${what} twice. Answer to go on.` },
    };
    // taken: it is on the issue now
    const folders = yield* RunsFolderService;
    const done = folders.remove(join(folder(d, runId), name));

    const stronger = stage === 'reviewing' ? '' : askedStronger(got);
    if (stronger) {
      const attempt = run.snapshot.context.attempt;
      // a step up from the quick tier may be followed by one more, to the top, in the same stage
      const tried = run.facts.climbs.some(
        (c) => c.attempt === attempt && c.stage === stage && (c.to === 'deep' || !c.switched),
      );
      if (canClimb(d, run.facts) && !tried) {
        const to = climbTo(run.facts, 'chat');
        const said = `The chat asked for ${to === 'deep' ? 'the strongest' : 'a stronger'} model: ${stronger}`;
        yield* event({ type: 'asked_stronger' }, { detail: said, climbed: said }, (f) => {
          f.climbing = { by: 'chat', why: stronger, to };
        });
        return yield* done;
      }
      // asked before, or it has it already: told once plainly, then the owner is asked, never round and round
      const key = `${attempt} ${stage}`;
      if (run.facts.plainly !== key) {
        yield* event(
          { type: 'asked_stronger', again: true },
          { detail: `The chat asked again for a stronger model (${stronger}): there is none to give` },
          (f) => {
            f.plainly = key;
          },
        );
        return yield* done;
      }
      const text = `It asks again for a stronger model (${stronger}) and there is none to give. Answer to go on.`;
      yield* event({ type: 'question' }, { detail: text, ask: { kind: 'question', text } }, (f) => {
        f.note = clipWords(text, 300);
      });
      return yield* done;
    }

    const asked = typeof got['question'] === 'string' ? got['question'].trim() : '';
    if (asked) {
      yield* event({ type: 'question' }, { ask: { kind: 'question', text: clipWords(asked, ASK_MAX) } }, (f) => {
        f.note = clipWords(asked, 300);
      });
      return yield* done;
    }
    if (stage === 'planning') {
      const plan = readPlan(got, run.facts.criteriaAsked);
      if (plan.outcome === 'partial') {
        const long = plan.missing.join('; ');
        yield* set({ decision: { why: `plan too long: ${long}` } });
        yield* event(
          { type: 'handed', outcome: 'partial', missing: plan.missing },
          {
            detail: clipWords(`The plan is too long: ${long}. Sent it back.`, RUN_TEXT.detail),
            ask: {
              kind: 'question',
              text: clipWords(`The plan is still too long: ${long}. Answer to go on.`, ASK_MAX),
            },
          },
        );
        return yield* done;
      }
      if (plan.outcome !== 'complete') {
        yield* event({ type: 'handed', outcome: 'missing' }, missing);
        return;
      }
      const p = plan.plan;
      const parts = run.dispatch.followed === undefined ? plan.parts : []; // a followed run does it all
      // the size of this run's part, else of the whole plan
      const size = {
        level: parts[0]?.complexity ?? p.complexity,
        why: p.complexity_why,
        mechanical: p.mechanical,
        steps: p.step_complexity,
      };
      // where the worktree was before any work, to tell later what the run made there
      const start =
        run.facts.start ||
        ((worktree ? yield* Effect.promise(() => d.workspace.checkout(worktree, '')) : undefined)?.head ?? '');
      const read = {
        plan: p.plan,
        risk: p.risk,
        reasons: p.reasons,
        touches: p.touches,
        parts,
        size,
        build: '' as const,
        noPr: p.no_pr && run.dispatch.followed === undefined, // a followed run always ends in a pull request
        start,
        doneWhen: run.facts.criteriaAsked
          ? p.done_when.map((c) => ({ text: c.text, byMerge: c.by_merge, met: '' }))
          : [],
      };
      const facts = { ...run.facts, ...read };
      const text = planText(facts, sizeLine(d, facts));
      yield* event(
        { type: 'planned', risky: risky(facts), split: parts.length > 1 },
        {
          detail: clipWords(`Plan. ${text}`, RUN_TEXT.detail),
          ask: { kind: 'plan', text },
        },
        (f, chats) => {
          Object.assign(f, read);
          chats.plan = ''; // the plan is in the work chat it was read in
          f.approved = !needsOk(run.snapshot.context.settings, risky(facts));
        },
      );
      return yield* done;
    }
    if (stage === 'working' || stage === 'fixing') {
      const covers = coveredBy(run.facts.plan, run.facts.parts);
      // a followed run's follower needs its pull request, and one the run has is never left behind
      const mayEnd = run.dispatch.followed === undefined && !run.facts.pr;
      // a round for CI alone: the review approved with nothing open, and no owner asked for a change since
      const { rounds, verdict } = run.snapshot.context;
      const mayWait =
        stage === 'fixing' &&
        rounds > 0 &&
        verdict === 'approve' &&
        !run.facts.review.open &&
        run.facts.ci === 'failing';
      const ending = { mayEnd, criteria: run.facts.doneWhen, mayWait };
      let work = readWork(got, run.facts.plan, covers, stage === 'working' ? 'work' : 'fix', ending);
      if (work.outcome === 'waits') {
        const pr = yield* prState(run.facts);
        const handed = yield* handedNow(run.facts, worktree);
        const detail = clipWords(`Waiting: ${work.waits}`, RUN_TEXT.detail);
        yield* event({ type: 'waits' }, { detail, wait: PERSON_WAIT }, (f) => {
          Object.assign(f, { ci: pr?.ci ?? f.ci, failing: pr?.failing ?? f.failing, handedOver: handed });
          Object.assign(f, { note: '', talk: false, autoTried: false });
        });
        return yield* done;
      }
      if (work.outcome === 'complete' && !work.pr) {
        const left = yield* workLeft(d, worktree, run.facts.start);
        if (left) work = { outcome: 'partial', missing: [left] };
      }
      if (work.outcome === 'missing') {
        yield* event({ type: 'handed', outcome: 'missing' }, missing);
        return;
      }
      if (work.outcome === 'partial') {
        // the completion guard: never taken while a plan step is neither done nor moved
        const left = work.missing.join('; ');
        yield* set({ decision: { why: `hand-over incomplete: ${work.missing.length} step(s) left` } });
        yield* event(
          { type: 'handed', outcome: 'partial', missing: work.missing },
          {
            detail: clipWords(`The hand-over leaves out: ${left}. Sent it back.`, RUN_TEXT.detail),
            ask: {
              kind: 'question',
              text: clipWords(`The hand-over still leaves out: ${left}. Answer to go on.`, ASK_MAX),
            },
          },
        );
        return yield* done;
      }
      if (work.outcome !== 'complete') return;
      const moved = work.moved.length ? ` Moved: ${work.moved.map((m) => `${m.step} to ${m.issue}`).join(', ')}.` : '';
      const named = work.pr;
      const proofs = work.met;
      const prove = (f: Facts) => {
        f.doneWhen = f.doneWhen.map((c, i) => ({ ...c, met: proofs.find((p) => p.n === i + 1)?.met ?? c.met }));
      };
      if (!named) {
        const result = work.result;
        yield* event({ type: 'finished' }, { detail: `No pull request needed.${moved}` }, (f) => {
          prove(f);
          Object.assign(f, { result, noPr: true, handed: 'complete', moved: work.moved, note: '', talk: false });
        });
        return yield* done;
      }
      const handed = yield* handedNow({ ...run.facts, pr: named }, worktree);
      const change = (f: Facts) => {
        prove(f);
        Object.assign(f, { pr: named.url ? named : { ...named, url: f.pr?.url ?? '' }, note: '', noPr: false });
        Object.assign(f, { handedOver: handed, talk: false });
        f.branch ||= `docket/${run.dispatch.issue.identifier.toLowerCase()}`;
        if (stage === 'working') Object.assign(f, { handed: 'complete', moved: work.moved });
      };
      if (stage === 'fixing') {
        const rounds = run.snapshot.context.rounds;
        yield* event(
          { type: 'fixed' },
          { detail: rounds ? `round ${rounds} fixed` : 'What you asked for is in' },
          change,
        );
      } else {
        yield* event({ type: 'pr_opened' }, { detail: `${named.repo}#${named.number}${moved}`, pr: named }, change);
      }
      return yield* done;
    }
    if (stage === 'finishing') {
      const proofs = readMet(got, run.facts.doneWhen, true);
      if (proofs.missing.length) {
        const left = proofs.missing.join('; ');
        yield* event(
          { type: 'handed', outcome: 'partial', missing: proofs.missing },
          {
            detail: clipWords(`Still to meet: ${left}. Sent it back.`, RUN_TEXT.detail),
            ask: { kind: 'question', text: clipWords(`Still to meet: ${left}. Answer to go on.`, ASK_MAX) },
          },
        );
        return yield* done;
      }
      yield* event({ type: 'finished' }, { detail: 'What was left after the merge is done.' }, (f) => {
        f.doneWhen = f.doneWhen.map((c, i) => ({ ...c, met: proofs.met.find((p) => p.n === i + 1)?.met ?? c.met }));
        Object.assign(f, { finished: true, note: '', talk: false });
      });
      return yield* done;
    }
    // reviewing, in the agent's own review chat
    const review = readReview(got);
    if (review.outcome !== 'complete') {
      yield* event({ type: 'handed', outcome: 'missing' }, missing);
      return;
    }
    yield* reviewed(runId, run, review.verdict, review.summary, (f) => {
      read(f);
      if (f.reviewPlan && review.advised > 0) f.reviewPlan = { ...f.reviewPlan, advised: review.advised };
      if (f.reviewPlan && review.escalations.length) {
        f.reviewPlan = { ...f.reviewPlan, escalations: review.escalations };
      }
      f.review = {
        summary: review.summary,
        findings: review.findings,
        url: '',
        head: '',
        open: review.findings.length,
      };
    });
    yield* done;
  });
}

// What the run's worktree holds that ending with no pull request would leave behind ('' : nothing).
function workLeft(d: PipelineDeps, worktree: string, start: string): Effect.Effect<string> {
  return Effect.gen(function* workLeft() {
    const tree = worktree ? yield* Effect.promise(() => d.workspace.checkout(worktree, start, true)) : undefined;
    if (!tree) return 'a worktree Docket can read, to see it holds no changes';
    return tree.dirty.length || tree.ahead ? 'a pull request for the changes in your worktree (or drop them)' : '';
  });
}

// A verdict moves the run. Only an approval with no open finding and CI not failing goes to the merge (its ask says what
// GitHub shows of the PR); with CI still running it holds until CI is done (`holding`). Findings left open and failing
// CI go to a fix round, or to the owner once the rounds ran out; changes asked, the same.
function reviewed(
  runId: string,
  run: Loaded,
  verdict: 'approve' | 'changes',
  summary: string,
  change: (f: Facts) => void,
): Effect.Effect<void, GitHubFailed, Services> {
  return Effect.gen(function* reviewed() {
    const after = structuredClone(run.facts); // the ladder line says what this verdict adds (who advised)
    change(after);
    const open = after.review.open;
    const plan = after.reviewBy === 'agent' ? after.reviewPlan : null;
    const read = prState(run.facts);
    const pr = verdict === 'approve' ? yield* read : yield* read.pipe(Effect.orElseSucceed(() => undefined));
    const ci = pr?.ci ?? '';
    const clean = verdict === 'approve' && open === 0;
    const ladder = plan ? `\n${ladderLine(plan)}` : '';
    // the agent's own review read the PR as it was when it began: an approval never covers a commit pushed since
    const began = after.review.head || run.facts.reviewStart.head;
    if (clean && after.reviewBy === 'agent' && pr?.head && pr.head !== began) {
      yield* apply(
        runId,
        { type: 'moved' },
        { detail: clipWords(`New commits during its review: reviewing it again. ${summary}`, RUN_TEXT.detail) },
        (f) => {
          change(f);
          Object.assign(f, { holding: '', handedOver: null }); // the pushed commits are what is handed over now
          f.review.head = '';
        },
        'reviewing',
      );
      return;
    }
    if (clean && ci === 'running') {
      const detail = `Review: approved. ${summary}${ladder}\nCI is still running: the merge waits for it`;
      yield* note(runId, { detail: clipWords(detail, RUN_TEXT.detail) }, (f) => {
        change(f);
        Object.assign(f, { holding: 'ci', ciLooks: 0, ci, autoTried: false });
        if (!f.review.head) f.review.head = f.reviewStart.head;
      });
      return;
    }
    const failing = ci === 'failing';
    const word = verdict === 'changes' ? 'Review: changes asked.' : `Review: approved${open ? `, ${open} open` : ''}.`;
    const said = `${word} ${summary}${ladder}${failing && verdict === 'approve' ? '\nCI is failing' : ''}`;
    const rounds = run.snapshot.context.rounds;
    const left = [
      verdict === 'changes' && 'changes asked',
      open > 0 && `${open} open finding${open === 1 ? '' : 's'}`,
      failing && 'CI failing',
    ].filter(Boolean);
    const ask =
      clean && !failing
        ? mergeAsk(run.facts, pr)
        : {
            kind: 'question' as const,
            text: `Still ${left.join(' and ')} after ${rounds} fix rounds: take a look, then answer to go on.`,
          };
    yield* apply(
      runId,
      { type: 'reviewed', verdict, open, ciFailing: failing },
      { detail: clipWords(said, RUN_TEXT.detail), ask },
      (f) => {
        change(f);
        if (verdict === 'approve' && !f.review.head) f.review.head = f.reviewStart.head;
        Object.assign(f, { ci, failing: pr?.failing ?? [], holding: '', autoTried: false });
      },
      'reviewing',
    );
  });
}

// What the owner is asked of an approved PR with nothing open whose CI is not failing.
function mergeAsk(facts: Facts, pr: PullState | undefined): { kind: 'merge'; text: string } {
  const name = facts.pr ? `${facts.pr.repo}#${facts.pr.number}` : 'it';
  const ci = pr?.ci === 'passing' ? 'CI is green' : 'there is no CI';
  return {
    kind: 'merge',
    text: `Merge ${name}? The review approved it with no open findings, ${ci}, risk ${facts.risk}, ${pr?.files.length ?? 0} files changed.`,
  };
}

// An approved PR whose failing checks wait for a person: once none fails or runs it goes on as a green one; a check
// failing that did not at the hand-over is a CI fix round (or the owner's, once the rounds ran out).
function waitingOnPerson(runId: string, run: Loaded, pr: PullState | undefined): Look {
  return Effect.gen(function* waitingOnPerson() {
    if (!pr || pr.ci === 'running') return MERGE_LOOK_MS;
    const key = (c: FailedCheck) => `${c.workflow ?? ''}\n${c.name}`;
    const known = new Set(run.facts.failing.map(key));
    const fresh = pr.failing.filter((c) => !known.has(key(c)));
    const look: Change = (f) => {
      Object.assign(f, { ci: pr.ci, failing: pr.failing });
    };
    if (fresh.length) {
      const detail = `A check that did not fail before is failing: ${fresh.map((c) => c.name).join(', ')}`;
      const text = `CI is still failing after ${run.snapshot.context.rounds} fix rounds: take a look, then answer to go on.`;
      yield* apply(
        runId,
        { type: 'checks_failed' },
        { detail: clipWords(detail, RUN_TEXT.detail), ask: { kind: 'question', text } },
        look,
        'merge_ok',
      );
    } else if (pr.ci !== 'failing') {
      // the wait is cleared by a report of its own: Docket takes nothing else from one that clears a wait
      yield* note(runId, { wait: null });
      const detail = pr.ci === 'passing' ? 'CI is green' : 'No check is failing';
      yield* apply(runId, { type: 'wait_over' }, { detail, ask: mergeAsk(run.facts, pr) }, look, 'merge_ok');
    }
    return MERGE_LOOK_MS;
  });
}

// An approved review with nothing open whose merge ask waits for CI: looked at each minute until CI is done, then it
// goes on as a verdict just read (green or none: the merge ask; failing: a CI fix round). A CI that never finishes
// is the owner's to look at, after CI_WAITS looks.
function holding(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* holding() {
    const pr = yield* prState(run.facts);
    if (pr?.ci === 'running') {
      if (run.facts.ciLooks < CI_WAITS) {
        yield* patch(runId, (f) => {
          f.ciLooks += 1;
        }).pipe(Effect.ignore);
        return MERGE_LOOK_MS;
      }
      const text = `CI has not finished in ${CI_WAITS} minutes: take a look, then answer to go on.`;
      yield* apply(
        runId,
        { type: 'question' },
        { detail: text, ask: { kind: 'question', text } },
        (f) => {
          Object.assign(f, { holding: '', note: text });
        },
        'reviewing',
      );
      return OWNER_LOOK_MS;
    }
    yield* reviewed(runId, run, 'approve', run.facts.review.summary, () => undefined);
    return d.pollMs;
  });
}

// The companion's review: its answer, or the agent's own review chat when it refused, was withdrawn (its owner
// stopped it), or is late (not picked up within pickupMs, or silent for companionWaitMs: no answer and no sign of life
// since it picked it up or last gave one, not counting the time a usage limit held it: `limit`). Waiting is not failing.
function companionReview(d: PipelineDeps, runId: string, run: Loaded, limit: number | undefined): Look {
  return Effect.gen(function* companionReview() {
    const ctx = run.snapshot.context;
    const id = reviewId(runId, ctx);
    const reviews = yield* ReviewsService;
    let row = yield* reviews.get(id);
    if (!row) return d.pollMs; // its startReview effect makes it
    if (!handoverOver(row.state)) {
      const now = yield* nowMs;
      const looked = run.facts.limitLookedMs || now;
      const held = run.facts.limitHeldMs + (limit !== undefined ? now - looked : 0);
      yield* patch(runId, (f) => {
        f.limitHeldMs = held;
        f.limitLookedMs = now;
      }).pipe(Effect.ignore);
      const fresh = reviewWait(row.sign, now);
      const heard = row.sign?.at ?? row.takenMs ?? row.createdMs;
      const late =
        row.state === 'open'
          ? now - row.createdMs >= d.pickupMs &&
            `the companion did not pick it up within ${Math.round(d.pickupMs / MINUTE_MS)} minutes`
          : !fresh && now - heard - held >= d.companionWaitMs && 'no answer from the companion';
      // time offline is no answer's wait: its clock starts over once the internet is back
      const offline = Boolean(late) && !(yield* Effect.promise(() => network.online()));
      if (offline)
        yield* patch(runId, (f) => {
          f.limitHeldMs = now - heard;
        }).pipe(Effect.ignore);
      if (!late || offline) {
        yield* stageWait(runId, run, usage(limit) ?? fresh);
        return d.pollMs;
      }
      row = yield* reviews.refuse(row, late, now);
    }
    // a review that ended with no verdict: of a merged PR it is neither asked about nor done again
    const verdict = row.state === 'done' && Boolean(row.verdict);
    if (!verdict && (yield* lookAtPr(runId, run, true))?.state === 'MERGED') return d.pollMs;
    if (row.state === 'withdrawn') {
      // the owner stopped the review: final, so the run holds; their Nudge hands the PR over again
      if (stuckOf(run.snapshot)) return HELD_LOOK_MS;
      const text = REVIEW_STOPPED_TEXT;
      yield* apply(
        runId,
        { type: 'stalled', why: 'owner' },
        { detail: text, ask: { kind: 'stalled', text } },
        (f) => {
          f.note = 'the owner stopped the companion review';
        },
        'reviewing',
      );
      return HELD_LOOK_MS;
    }
    if (row.state === 'done' && (row.verdict === 'approve' || row.verdict === 'changes')) {
      const { summary, url, head, findings } = row;
      yield* reviewed(runId, run, row.verdict, summary, (f) => {
        // one that names no commit reviewed the one it was handed; its findings are on GitHub, in its published review
        f.review = { summary, findings: [], url, head: head || f.reviewStart.head, open: findings };
      });
      return d.pollMs;
    }
    // it can't review (no GitHub App, its review ended without publishing, or it was stopped): the agent's own chat does
    yield* apply(
      runId,
      { type: 'review_fallback' },
      { detail: clipWords(`The companion did not review it: ${row.problem || row.state}`, RUN_TEXT.detail) },
      (f) => {
        f.reviewBy = 'agent';
      },
      'reviewing',
    );
    return d.pollMs;
  });
}

// --- merging ---------------------------------------------------------------------------------------------------------

// The merge effect merges; here the card says when it waits for the chat.
function merging(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* merging() {
    const talk = yield* ownerTalk(runId, run);
    if (talk !== 'busy') return talk === 'quiet' ? MERGE_LOOK_MS : d.pollMs;
    if (run.facts.note !== MERGE_WAITS) {
      yield* note(runId, { detail: MERGE_WAITS }, (f) => {
        f.note = MERGE_WAITS;
      });
    }
    return d.pollMs;
  });
}

// An approved PR: merged on GitHub meanwhile, or alone under the low_risk rule; else it waits for the owner's answer
// (or, under `never`, for them to merge it on GitHub).
function mergeOk(d: PipelineDeps, runId: string, run: Loaded, looked: PullState | undefined): Look {
  return Effect.gen(function* mergeOk() {
    // the tick's own look, asked again when it got no answer: then this look fails and comes back
    const pr = looked ?? (yield* prState(run.facts));
    // no merge, by itself or for new commits, while the chat is at something the owner said
    if ((yield* ownerTalk(runId, run)) !== 'quiet') return d.pollMs;
    if (pr?.head && pr.head !== run.facts.review.head) {
      // a change asked in one of its chats goes on: reviewed once that is done, not at each commit
      if ((yield* chatsOf(run)).some((c) => c.runs.going.length)) return MERGE_LOOK_MS;
      const detail = 'New commits since its review: reviewing it again';
      const fresh: Change = (f) => {
        f.handedOver = null;
      };
      yield* apply(runId, { type: 'moved' }, { detail }, fresh, 'merge_ok');
      return MERGE_LOOK_MS;
    }
    if (run.snapshot.context.waiting) return yield* waitingOnPerson(runId, run, pr);
    const rule = run.snapshot.context.settings.merge;
    if (rule === 'low_risk' && !run.facts.autoTried) {
      const lowRiskNow = lowRisk(run.facts, run.snapshot.context.verdict, pr);
      yield* patch(runId, (f) => {
        f.autoTried = true;
        f.ci = pr?.ci ?? '';
      }).pipe(Effect.ignore);
      if (run.snapshot.can({ type: 'auto_merge', lowRisk: lowRiskNow })) {
        const detail = 'merge: low risk, review approved, CI green';
        yield* apply(runId, { type: 'auto_merge', lowRisk: lowRiskNow }, { detail }, undefined, 'merge_ok');
      }
    }
    if (rule === 'never' && !run.facts.note.startsWith('Ready to merge')) {
      const link = run.facts.pr?.url || (run.facts.pr ? `${run.facts.pr.repo}#${run.facts.pr.number}` : '');
      const said = `Ready to merge: merge it on GitHub (${link}).`;
      yield* note(runId, { detail: said }, (f) => {
        f.note = said;
      });
    }
    return MERGE_LOOK_MS;
  });
}

// --- halting ---------------------------------------------------------------------------------------------------------

// A stopping or failed run whose stop T3 took: T3 is read after each of HALT_CHECK_MS until its chats show settled.
function halting(d: PipelineDeps, runId: string, run: Loaded): Look {
  return Effect.gen(function* halting() {
    const state = haltOf(run.snapshot);
    if (state === 'requesting') return MERGE_LOOK_MS; // its haltChats effect moves it on
    if (state !== 'confirming') return undefined;
    const now = yield* nowMs;
    if (now < run.facts.haltReadMs) return run.facts.haltReadMs - now;
    const read = yield* chatsOf(run);
    const going = read.filter((c) => c.runs.going.length);
    const stage: Stage = stageOf(run.snapshot);
    const saw = (list: typeof read) => list.map((c) => seen(c.name, c.thread, c.runs)).join('; ');
    const checks = run.snapshot.context.checks;
    const event: PipelineEvent = going.length
      ? { type: 'still_running', why: saw(going) }
      : { type: 'chats_settled', why: saw(read) || 'the run started no T3 chat' };
    yield* apply(
      runId,
      event,
      { detail: run.facts.ended },
      (f) => {
        f.haltReadMs = now + (HALT_CHECK_MS[checks + 1] ?? HALT_CHECK_MS[0]);
      },
      stage,
    );
    return d.pollMs;
  });
}
