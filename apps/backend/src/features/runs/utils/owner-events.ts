// What the Docket service sends for the owner: a run to start (or start again), a stop, an answer to what the run
// asked, a comment for its chat. Each holds the run's lock; an answer nothing waits on is refused (NotWaiting).
import { Effect } from 'effect';
import { askOf, begin, restore, save, stageOf, step, stuckOf, type PipelineEvent } from '@/features/runs/machine.ts';
import { CHAT_STAGES, RUN_TEXT, type Stage } from '@agentlab/core/docket-model';
import { clipWords } from '@agentlab/core/text-rules';
import { RunsRepository } from '@/features/runs/repository.ts';
import {
  approvedIn,
  boardless,
  canClimb,
  climbTo,
  freshFacts,
  ownBranch,
  planChatOf,
  type Decision,
  type Dispatch,
} from './pipeline.ts';
import { NotWaiting, type T3Unreachable } from '@/features/runs/errors.ts';
import { set } from './log.ts';
import { Deps, locked, nowMs, T3, type Services } from '@/features/runs/utils/services.ts';
import { COMMENT_MAX, commentKey } from './comments.ts';
import { resumableOf } from './resume.ts';
import { applyUnlocked, bindingOf, columnsOf, load, note, noteUnlocked, patch } from './moves.ts';

// A run to start (or start again after it was stopping, stopped or failed); the same run while it goes on is a no-op,
// but one still queued here ticks now (its owner tried again). True: a followed run that goes on again, for its
// follower to hear.
export function startRun(start: Dispatch): Effect.Effect<boolean, never, Services> {
  const runId = start.runId;
  return locked(
    runId,
    Effect.gen(function* startRun() {
      const repo = yield* RunsRepository;
      const now = yield* nowMs;
      const old = yield* load(runId);
      // a followed run stays its follower's: its task and its own settings, whatever the card's board says
      const { followed } = old?.dispatch ?? start;
      const dispatch = old && followed !== undefined ? { ...start, followed, settings: old.dispatch.settings } : start;
      const settings = dispatch.settings;
      yield* set({ run: { id: runId }, issue: { key: dispatch.issue.identifier }, decision: { event: 'start' } });
      if (old) {
        const stage = stageOf(old.snapshot);
        if (stage === 'queued') {
          yield* noteUnlocked(runId, { detail: `attempt ${old.snapshot.context.attempt}` }, (f) => {
            f.wait = '';
          });
          return followed !== undefined;
        }
        if (stage !== 'stopping' && stage !== 'stopped' && stage !== 'failed') {
          return followed !== undefined && stage !== 'merged' && stage !== 'done';
        }
        const [requeued] = step(old.snapshot, { type: 'requeue' });
        old.snapshot = restore({ stage: 'queued', context: { ...requeued.context, settings } });
        old.dispatch = dispatch;
        const {
          note: last,
          reports,
          owed,
          project,
          picked,
          plan,
          parts,
          risk,
          reasons,
          touches,
          pr,
          handed,
          noPr,
          start,
          criteriaAsked,
          doneWhen,
          unfollowed, // until its follower takes it back
          objections, // the owner's, which a new plan still has to meet
          told,
          size,
          build,
          tier,
          climbs,
        } = old.facts;
        const words = { objections, told, size, build, tier, climbs };
        const same = { note: last, reports, owed, project, picked, plan, parts, risk, reasons, touches, pr, handed };
        const { merged } = old.facts;
        const kept = { ...same, ...words, noPr, start, criteriaAsked, doneWhen, merged, unfollowed };
        // a followed run's branch is named after its run: the issue can't give it again, as a card's can
        const branch = old.facts.branch.startsWith('fix/') ? old.facts.branch : '';
        old.facts = { ...freshFacts(), ...kept, branch, approved: approvedIn(old.facts) };
        old.chats = { work: '', plan: plan.length ? planChatOf(old.chats) : '', review: '' }; // its plan and chat are kept
        // the run, the issue and settings as now, and what the old attempt still owed (a chat's message, a merge: not
        // this attempt's) dropped, in one write
        yield* repo.requeue(runId, { ...columnsOf(old, now), dispatch }, bindingOf(old, now));
      } else {
        yield* repo.insert({
          runId,
          dispatch,
          saved: save(begin(settings)),
          facts: { ...freshFacts(), branch: dispatch.followed === undefined ? '' : ownBranch(dispatch) },
          updatedMs: now,
        });
      }
      const attempt = (yield* load(runId))?.snapshot.context.attempt ?? 1;
      yield* noteUnlocked(runId, { detail: `attempt ${attempt}` });
      return old !== undefined && followed !== undefined;
    }),
  );
}

// The run stops or fails (`ended` says why, as its card does); a run already over stays.
export function overUnlocked(
  runId: string,
  event: PipelineEvent,
  ended: string,
  note?: string,
  closes = '',
): Effect.Effect<void, never, Services> {
  return applyUnlocked(runId, event, { detail: clipWords(ended, RUN_TEXT.detail) }, (f) => {
    f.ended = clipWords(ended, RUN_TEXT.detail);
    f.closes = clipWords(closes, 4000);
    if (note !== undefined) f.note = note;
  }).pipe(Effect.asVoid);
}

// The run is stopping, its chats halt and its companion review is withdrawn. `closes`: why nothing is left to do, which
// its card says as it is canceled.
export function stopRun(runId: string, by: string, closes = ''): Effect.Effect<void, never, Services> {
  return locked(runId, overUnlocked(runId, { type: 'stop' }, `stopped by ${by}`, undefined, closes));
}

export function fail(runId: string, why: string): Effect.Effect<void, never, Services> {
  return locked(runId, failUnlocked(runId, why));
}

export function failUnlocked(runId: string, why: string): Effect.Effect<void, never, Services> {
  return overUnlocked(runId, { type: 'fail' }, why, clipWords(why, 300));
}

const WAITS: Record<string, Stage> = { plan: 'plan_ok', merge: 'merge_ok', question: 'blocked' };

// The owner's answer to what the run asked; one it does not wait on (any more) is refused.
export function decide(decision: Decision): Effect.Effect<void, NotWaiting, Services> {
  const id = decision.runId;
  return locked(
    id,
    Effect.gen(function* decide() {
      const now = yield* nowMs;
      const run = yield* load(id);
      if (!run) return yield* Effect.fail(NotWaiting.of('No such run.'));
      yield* set({
        run: { id },
        issue: { key: run.dispatch.issue.identifier },
        decision: { event: `decide ${decision.ask}` },
      });
      const text = (decision.text ?? '').split(/\s+/).filter(Boolean).join(' ').slice(0, 2000);
      const stop = () => overUnlocked(id, { type: 'stop' }, `stopped by ${decision.by}`);
      const move = (e: PipelineEvent, detail: string, change?: Parameters<typeof applyUnlocked>[3], climbed?: string) =>
        applyUnlocked(
          id,
          e,
          { detail: clipWords(detail, RUN_TEXT.detail), ...(climbed ? { climbed } : {}) },
          change,
        ).pipe(Effect.asVoid);
      switch (decision.ask) {
        case 'stop':
          if (decision.yes) yield* stop();
          return;
        case 'start':
          return; // the service starts runs itself
        case 'plan':
        case 'merge':
        case 'question':
          break;
        case 'stalled': {
          if (!stuckOf(run.snapshot)) return yield* Effect.fail(NotWaiting.of('Nothing waits on that answer here.'));
          if (!decision.yes) return yield* stop();
          if (run.snapshot.context.hold === 'gone') {
            return yield* Effect.fail(NotWaiting.of('Its chat is gone from T3: stop the run, then Resume it.'));
          }
          return yield* move({ type: 'nudged' }, `nudged by ${decision.by}`, (f) => {
            f.note = '';
            f.activeMs = now;
          });
        }
      }
      if (stageOf(run.snapshot) !== WAITS[decision.ask]) {
        return yield* Effect.fail(NotWaiting.of('Nothing waits on that answer here.'));
      }
      if (decision.ask === 'plan') {
        if (text) {
          const d = yield* Deps;
          const sentBack = run.facts.objections.length + 1;
          const after = d.modelSettings().planEscalate;
          const by = decision.strongest ? 'owner' : after > 0 && sentBack >= after ? 'sent_back' : undefined;
          const why = by === 'owner' ? 'you asked for it' : `sent back ${sentBack} times`;
          const climb = by && canClimb(d, run.facts) ? { by, why, to: climbTo(run.facts, by) } : null;
          const said = climb
            ? `Planning again with the strongest model (${why}): ${text}`
            : `plan change asked: ${text}`;
          return yield* move(
            { type: 'plan_answer', yes: false, change: true, text },
            said,
            (f) => {
              Object.assign(f, { plan: [], parts: [], approved: false, climbing: climb });
              f.objections = [...f.objections, text].slice(-20);
            },
            climb ? `${by === 'owner' ? 'You asked' : 'Docket asked'} for the strongest model: ${why}.` : undefined,
          );
        }
        if (!decision.yes)
          return yield* overUnlocked(id, { type: 'plan_answer', yes: false, change: false }, 'plan declined');
        return yield* move({ type: 'plan_answer', yes: true, change: false }, 'plan approved', (f) => {
          f.approved = true;
          if (decision.build) f.build = decision.build;
        });
      }
      if (decision.ask === 'merge') {
        if (decision.yes) return yield* move({ type: 'merge_answer', yes: true }, `merge: yes (${decision.by})`);
        const said = 'Not merged. Merge it on GitHub when you want; Docket follows.';
        return yield* move({ type: 'merge_answer', yes: false }, said, (f) => {
          f.note = said;
        });
      }
      // a blocked run's question: the answer goes to the chat, and the run goes back where it was
      if (!text) return yield* Effect.fail(NotWaiting.of('Answer in words.'));
      yield* move({ type: 'answered', text }, `answered: ${text}`, (f) => {
        f.note = '';
      });
    }),
  );
}

// Who follows the run can't answer what it asks: the owner is asked on its card, in these words.
export function passOn(runId: string, text: string): Effect.Effect<void, never, Services> {
  return locked(
    runId,
    Effect.gen(function* passOn() {
      const run = yield* load(runId);
      const kind = run && askOf(run.snapshot);
      if (!kind || run.facts.passed) return;
      yield* noteUnlocked(runId, { detail: clipWords(text, RUN_TEXT.detail), ask: { kind, text } }, (f) => {
        f.passed = true;
      });
    }),
  );
}

// Its follower is done with it, for good: what it waits on now, and every later ask, reaches its card. `text` asks it in
// their words ('' : the run's own).
export function letGo(runId: string, text: string): Effect.Effect<void, never, Services> {
  return locked(
    runId,
    Effect.gen(function* letGo() {
      const run = yield* load(runId);
      if (run?.dispatch.followed === undefined || run.facts.unfollowed) return;
      const kind = askOf(run.snapshot);
      const said = text || run.facts.asked;
      const report = kind && said ? { detail: clipWords(said, RUN_TEXT.detail), ask: { kind, text: said } } : {};
      yield* noteUnlocked(runId, report, (f) => {
        f.unfollowed = true;
      });
    }),
  );
}

// Its follower takes it back: what it asks is theirs to answer again.
export function follow(runId: string): Effect.Effect<void, never, Services> {
  return locked(
    runId,
    Effect.gen(function* follow() {
      const run = yield* load(runId);
      if (!run?.facts.unfollowed) return;
      yield* noteUnlocked(runId, {}, (f) => {
        f.unfollowed = false;
        f.passed = false;
      });
    }),
  );
}

// Tells Docket, for each issue, what its newest over run can be resumed to: runs that ended before this was reported
// (or while the link was down) become resumable too.
export function reportResumables(): Effect.Effect<void, T3Unreachable, Services> {
  return Effect.gen(function* reportResumables() {
    for (const r of yield* (yield* RunsRepository).newestPerIssue()) {
      if ((r.stage !== 'failed' && r.stage !== 'stopped') || boardless(r.dispatch)) continue;
      const resumable = yield* resumableOf(r.runId, r.dispatch);
      yield* note(r.runId, { resumable });
    }
  });
}

// A comment after the chat handed over: one while it is asked something is its answer; one in review, before or at the
// merge goes to the chat and moves nothing until the chat changes something (talk.ts). Undefined: the chat works, so
// the comment only joins it (steer).
const STEERS: ReadonlySet<Stage> = new Set(['pr_open', 'reviewing', 'merge_ok', 'merging']);

function steerBack(
  runId: string,
  text: string,
  key: string,
  comment: string | undefined,
): Effect.Effect<boolean | undefined, never, Services> {
  return locked(
    runId,
    Effect.gen(function* steerBack() {
      const run = yield* load(runId);
      if (!run?.chats.work) return false;
      const stage = stageOf(run.snapshot);
      if (stage !== 'blocked' && !STEERS.has(stage)) return undefined;
      if (key && run.facts.told.includes(key)) return true;
      const said = clipWords(text, COMMENT_MAX);
      const answered = stage === 'blocked';
      const detail = answered ? `answered: ${text}` : `Your comment is with its chat: ${text}`;
      // the question it asks stays as it was: a report without it would clear it
      const kind = answered ? null : askOf(run.snapshot);
      const moved = yield* applyUnlocked(
        runId,
        answered ? { type: 'answered', text: said } : { type: 'told', text: said, ...(comment ? { comment } : {}) },
        {
          detail: clipWords(detail, RUN_TEXT.detail),
          ...(kind ? { ask: { kind, text: run.facts.asked } } : {}),
        },
        (f) => {
          if (answered) Object.assign(f, { note: '', holding: '' });
          else f.talk = true;
          if (key) f.told = [...f.told, key];
        },
      );
      return moved !== undefined;
    }),
  );
}

// The owner's plain comment on the issue reaches the run's work chat, like a message in it, while a chat of the run
// works or once it handed over; whether it took it. One it did not take, or that came while no chat worked, goes with the next message the run
// sends there (effects.ts), which `told` keeps from telling twice. Held with the lane that sends those, so neither
// overtakes the other.
export function steer(runId: string, text: string, comment?: string): Effect.Effect<boolean, never, Services> {
  const key = comment ? commentKey(comment, text) : '';
  const joins = locked(
    `${runId}:t3`,
    Effect.gen(function* steer() {
      const run = yield* load(runId);
      if (!run?.chats.work || !CHAT_STAGES.includes(stageOf(run.snapshot))) return false;
      if (key && run.facts.told.includes(key)) return true; // its chat has it already
      const said = `The owner commented on ${run.dispatch.issue.identifier}, a requirement: ${clipWords(text, COMMENT_MAX)}`;
      const t3 = yield* T3;
      const taken = yield* t3.message(run.chats.work, said).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (taken && key) {
        yield* patch(runId, (f) => {
          f.told = [...f.told, key];
        }).pipe(Effect.ignore);
      }
      return taken;
    }),
  );
  return Effect.flatMap(steerBack(runId, text, key, comment), (took) =>
    took === undefined ? joins : Effect.succeed(took),
  );
}
