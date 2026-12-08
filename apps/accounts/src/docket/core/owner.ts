// What the Docket service sends for the owner: a run to start (or start again), a stop, an answer to what the run
// asked, a comment for its chat. Each holds the run's lock; an answer nothing waits on is refused (NotWaiting).
import { and, desc, eq, inArray } from 'drizzle-orm';
import { Effect } from 'effect';
import { toMs } from '@agentlab/platform/utils/time';
import { begin, restore, save, stageOf, step, stuckOf, type PipelineEvent } from '../pipeline-machine.ts';
import { CHAT_STAGES, type Stage } from '@agentlab/core/docket-model';
import { effects, runs } from '../../db/index.ts';
import { approvedIn, freshFacts, type Decision, type Dispatch } from '../pipeline.ts';
import { NotWaiting, type T3Unreachable } from './errors.ts';
import { set } from './log.ts';
import { Deps, locked, nowS, T3, type Services } from './services.ts';
import { resumableOf } from './resume.ts';
import { applyUnlocked, loadWith, note, noteUnlocked, store } from './store.ts';

// A run to start (or start again after it was stopping, stopped or failed); the same run while it goes on is a no-op,
// but one still queued here ticks now (its owner tried again).
export function startRun(dispatch: Dispatch): Effect.Effect<void, never, Services> {
  const runId = dispatch.runId;
  return locked(
    runId,
    Effect.gen(function* startRun() {
      const d = yield* Deps;
      const now = yield* nowS;
      const settings = dispatch.settings;
      const old = loadWith(d, runId);
      yield* set({ run: { id: runId }, issue: { key: dispatch.issue.identifier }, decision: { event: 'start' } });
      if (old) {
        const stage = stageOf(old.snapshot);
        if (stage === 'queued') {
          yield* noteUnlocked(runId, { detail: `attempt ${old.snapshot.context.attempt}` }, (f) => {
            f.wait = '';
          });
          return;
        }
        if (stage !== 'stopping' && stage !== 'stopped' && stage !== 'failed') return;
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
        } = old.facts;
        const planThread = plan.length ? old.facts.planThread || old.facts.thread : ''; // its plan and chat are kept
        const kept = { note: last, reports, owed, project, picked, plan, parts, risk, reasons, touches, pr, handed };
        old.facts = { ...freshFacts(), ...kept, planThread, approved: approvedIn(old.facts) };
        yield* store(runId, old);
        d.db.update(runs).set({ dispatch }).where(eq(runs.runId, runId)).run(); // the issue and settings as now
        // what the old attempt still owed (a chat's message, a merge) is not this attempt's
        d.db
          .update(effects)
          .set({ state: 'dropped' })
          .where(
            and(
              eq(effects.runId, runId),
              inArray(effects.state, ['pending', 'held']),
              inArray(effects.lane, ['t3', 'gh']),
            ),
          )
          .run();
      } else {
        d.db
          .insert(runs)
          .values({
            runId,
            dispatch,
            saved: save(begin(settings)),
            facts: freshFacts(),
            stage: 'queued',
            updatedMs: toMs(now),
          })
          .run();
      }
      const attempt = loadWith(d, runId)?.snapshot.context.attempt ?? 1;
      yield* noteUnlocked(runId, { detail: `attempt ${attempt}` });
    }),
  );
}

// The run stops or fails (`ended` says why, as its card does); a run already over stays.
export function overUnlocked(
  runId: string,
  event: PipelineEvent,
  ended: string,
  note?: string,
): Effect.Effect<void, never, Services> {
  return applyUnlocked(runId, event, { detail: ended.slice(0, 2000) }, (f) => {
    f.ended = ended.slice(0, 2000);
    if (note !== undefined) f.note = note;
  }).pipe(Effect.asVoid);
}

// The run is stopping, its chats halt and its companion review is withdrawn.
export function stopRun(runId: string, by: string): Effect.Effect<void, never, Services> {
  return locked(runId, overUnlocked(runId, { type: 'stop' }, `stopped by ${by}`));
}

export function fail(runId: string, why: string): Effect.Effect<void, never, Services> {
  return locked(runId, failUnlocked(runId, why));
}

export function failUnlocked(runId: string, why: string): Effect.Effect<void, never, Services> {
  return overUnlocked(runId, { type: 'fail' }, why, why.slice(0, 300));
}

const WAITS: Record<string, Stage> = { plan: 'plan_ok', merge: 'merge_ok', question: 'blocked' };

// The owner's answer to what the run asked; one it does not wait on (any more) is refused.
export function decide(decision: Decision): Effect.Effect<void, NotWaiting, Services> {
  const id = decision.runId;
  return locked(
    id,
    Effect.gen(function* decide() {
      const d = yield* Deps;
      const now = yield* nowS;
      const run = loadWith(d, id);
      if (!run) return yield* Effect.fail(NotWaiting.of('No such run.'));
      yield* set({
        run: { id },
        issue: { key: run.dispatch.issue.identifier },
        decision: { event: `decide ${decision.ask}` },
      });
      const text = (decision.text ?? '').split(/\s+/).filter(Boolean).join(' ').slice(0, 2000);
      const stop = () => overUnlocked(id, { type: 'stop' }, `stopped by ${decision.by}`);
      const move = (e: PipelineEvent, detail: string, change?: Parameters<typeof applyUnlocked>[3]) =>
        applyUnlocked(id, e, { detail: detail.slice(0, 2000) }, change).pipe(Effect.asVoid);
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
            f.active = now;
          });
        }
      }
      if (stageOf(run.snapshot) !== WAITS[decision.ask]) {
        return yield* Effect.fail(NotWaiting.of('Nothing waits on that answer here.'));
      }
      if (decision.ask === 'plan') {
        if (text) {
          return yield* move(
            { type: 'plan_answer', yes: false, change: true, text },
            `plan change asked: ${text}`,
            (f) => {
              Object.assign(f, { plan: [], parts: [], approved: false });
            },
          );
        }
        if (!decision.yes)
          return yield* overUnlocked(id, { type: 'plan_answer', yes: false, change: false }, 'plan declined');
        return yield* move({ type: 'plan_answer', yes: true, change: false }, 'plan approved', (f) => {
          f.approved = true;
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

// Tells Docket, for each issue, what its newest over run can be resumed to: runs that ended before this was reported
// (or while the link was down) become resumable too.
export function reportResumables(): Effect.Effect<void, T3Unreachable, Services> {
  return Effect.gen(function* reportResumables() {
    const d = yield* Deps;
    const rows = d.db
      .select({ runId: runs.runId, dispatch: runs.dispatch, stage: runs.stage })
      .from(runs)
      .orderBy(desc(runs.updatedMs))
      .all();
    const seen = new Set<string>();
    for (const r of rows) {
      const dispatch = r.dispatch as Dispatch;
      const key = dispatch.issue.id ?? `${dispatch.issue.board.id}/${dispatch.issue.identifier}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (r.stage !== 'failed' && r.stage !== 'stopped') continue;
      const resumable = yield* resumableOf(r.runId, dispatch);
      yield* note(r.runId, { resumable });
    }
  });
}

// The owner's plain comment on the issue reaches the run's work chat, like a message in it, while a chat of the run
// works; whether it took it.
export function steer(runId: string, text: string): Effect.Effect<boolean, never, Deps | T3> {
  return Effect.gen(function* steer() {
    const d = yield* Deps;
    const run = loadWith(d, runId);
    if (!run?.facts.thread || !CHAT_STAGES.includes(stageOf(run.snapshot))) return false;
    const said = `The owner commented on ${run.dispatch.issue.identifier}: ${text.slice(0, 2000)}`;
    const t3 = yield* T3;
    return yield* t3.message(run.facts.thread, said).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });
}
