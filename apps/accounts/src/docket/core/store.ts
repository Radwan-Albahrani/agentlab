// A run's record in runs.db and its moves. A move is the run machine's pure step (XState's `transition`) on the saved
// snapshot: the new snapshot, the facts it changes, the effects it owes and its report to the Docket service are
// saved in one transaction, then the effects' lanes are drained and the run ticks. Nothing is kept in memory between
// moves, so a restart anywhere loses nothing.
import { and, eq, inArray } from 'drizzle-orm';
import { Effect } from 'effect';
import {
  askOf,
  haltOf,
  restore,
  save,
  stageOf,
  step,
  stuckOf,
  type Effect as Owes,
  type PipelineEvent,
  type PipelineSnapshot,
  type SavedRun,
} from '../pipeline-machine.ts';
import { restoreTurn, saveTurn, turnStep } from '../turn-machine.ts';
import { CHAT_STAGES, type Hold, type Resumable, type Stage } from '@agentlab/core/docket-model';
import { toMs } from '@agentlab/platform/utils/time';
import { effects, handovers, runs } from '../../db/index.ts';
import { resumeToOf, stopOf } from '../../features/runs/index.ts';
import { moveHandover } from '../handover-machine.ts';
import { laneOf, type Lane, type Owed, type ReportInput } from '../owed.ts';
import {
  chatOf,
  factsFrom,
  HALT_RETRY_S,
  isOver,
  messageOf,
  type Dispatch,
  type Facts,
  type Loaded,
  type PipelineDeps,
  type Report,
} from '../pipeline.ts';
import { RunMissing, type T3Unreachable } from './errors.ts';
import { set } from './log.ts';
import { resumableOf } from './resume.ts';
import { Deps, Jobs, locked, nowS, type Services } from './services.ts';

const OWNER_NOTES = new Set(['the owner stopped the chat', 'the owner stopped the companion review']);

export function loadWith(d: PipelineDeps, runId: string): Loaded | undefined {
  const row = d.db.select().from(runs).where(eq(runs.runId, runId)).get();
  if (!row) return undefined;
  const facts = factsFrom(row.facts as Partial<Facts>);
  const saved = row.saved as SavedRun;
  // a run held before holds were kept says why in its note
  if (saved.stuck && !saved.context.hold && OWNER_NOTES.has(facts.note)) saved.context.hold = 'owner';
  if (saved.stuck && !facts.heldAt) facts.heldAt = row.updatedMs / 1000; // held before heldAt was kept: no later than its save

  return { dispatch: row.dispatch as Dispatch, snapshot: restore(saved), facts };
}

// The run as runs.db has it now (undefined: no such run).
export function load(runId: string): Effect.Effect<Loaded | undefined, never, Deps> {
  return Effect.gen(function* load() {
    return loadWith(yield* Deps, runId);
  });
}

// The run, or a RunMissing failure.
export function loaded(runId: string): Effect.Effect<Loaded, RunMissing, Deps> {
  return Effect.flatMap(load(runId), (run) => (run ? Effect.succeed(run) : Effect.fail(RunMissing.of(runId))));
}

export function store(runId: string, run: Loaded): Effect.Effect<void, never, Deps> {
  return Effect.gen(function* store() {
    const d = yield* Deps;
    const now = yield* nowS;
    d.db.update(runs).set(columnsOf(run, now)).where(eq(runs.runId, runId)).run();
  });
}

// The run's columns as it is now; an over run's resume_to changes only when a report says it (read from T3 as it ends).
function columnsOf(run: Loaded, now: number, resumable?: Resumable) {
  const saved = save(run.snapshot);
  const over = isOver(stageOf(run.snapshot));
  return {
    saved,
    facts: run.facts,
    stage: saved.stage,
    ...stopOf(saved.stage, run.facts.ended),
    ...(!over ? { resumeTo: '' as const } : resumable !== undefined ? { resumeTo: resumeToOf(resumable) } : {}),
    updatedMs: toMs(now),
  };
}

// The facts alone, saved (nothing else runs in between: no await inside).
export function patch(runId: string, change: (f: Facts) => void): Effect.Effect<Loaded, RunMissing, Deps> {
  return Effect.gen(function* patch() {
    const run = yield* loaded(runId);
    change(run.facts);
    yield* store(runId, run);
    return run;
  });
}

function watched(snapshot: PipelineSnapshot): Stage | '' {
  const stage = stageOf(snapshot);
  return CHAT_STAGES.includes(stage) && !stuckOf(snapshot) ? stage : '';
}

export interface Applied {
  stage: Stage;
  effects: Owes[];
}

// The run takes `event` (under its lock): undefined when its stage does not take it, or it left `from` (the stage the
// event was read in) meanwhile.
export function apply(
  runId: string,
  event: PipelineEvent,
  report: Report = {},
  change?: (f: Facts) => void,
  from?: Stage,
): Effect.Effect<Applied | undefined, never, Services> {
  return locked(runId, applyUnlocked(runId, event, report, change, from));
}

// The same, for a unit that holds the run's lock already.
export function applyUnlocked(
  runId: string,
  event: PipelineEvent,
  report: Report = {},
  change?: (f: Facts) => void,
  from?: Stage,
): Effect.Effect<Applied | undefined, never, Services> {
  return Effect.gen(function* applyUnlocked() {
    const d = yield* Deps;
    const takes = (run: Loaded | undefined): run is Loaded =>
      run !== undefined && run.snapshot.can(event) && (!from || stageOf(run.snapshot) === from);
    // what an over run can be resumed to is read from T3 first: from the load on, nothing waits, so nothing is lost
    const peek = loadWith(d, runId);
    if (!takes(peek)) {
      const at = loadWith(d, runId);
      yield* set({ decision: { event: event.type, why: at ? `${stageOf(at.snapshot)} does not take it` : 'no run' } });
      return undefined;
    }
    const to = stageOf(step(peek.snapshot, event)[0]);
    const ends = to === 'stopping' || to === 'stopped' || to === 'failed';
    const resumable = ends ? yield* resumableReport(runId, peek) : {};
    const run = loadWith(d, runId);
    if (!takes(run)) return undefined;
    const now = yield* nowS;
    const hold = run.snapshot.context.hold;
    const before = watched(run.snapshot);
    const wasStuck = stuckOf(run.snapshot);
    const [next, owed] = step(run.snapshot, event);
    run.snapshot = next;
    change?.(run.facts);
    const watching = watched(next);
    if (watching !== '' && watching !== before) run.facts.active = now;
    if (stuckOf(next) && !wasStuck) run.facts.heldAt = now;
    const stage = stageOf(next);
    const asked = OWNERS.has(event.type);
    const rows = owed.flatMap((e) => owedRows(d, now, runId, run, e, hold, asked));
    const lanes = commit(d, now, runId, run, rows, { ...resumable, ...report });
    if (event.type === 'nudged' && hold === 'refused') lanes.add('t3'); // what it held is pending again: send it now
    yield* set({
      run: { id: runId, attempt: next.context.attempt },
      issue: { key: run.dispatch.issue.identifier },
      stage: { from: stageOf(peek.snapshot), to: stage },
      decision: { event: event.type },
      ...(next.context.hold ? { hold: next.context.hold } : {}),
    });
    yield* kickAll(runId, lanes);
    return { stage, effects: owed };
  });
}

// What an ending run can be resumed to; when T3 can't be read now, left out (the run's later report says it).
function resumableReport(runId: string, run: Loaded): Effect.Effect<Pick<Report, 'resumable'>, never, Services> {
  return resumableOf(runId, run.dispatch, run.facts).pipe(
    Effect.map((resumable) => ({ resumable })),
    Effect.catchTag('T3Unreachable', (e: T3Unreachable) =>
      set({ decision: { why: `resumable left out: ${e.why}` } }).pipe(Effect.as({})),
    ),
  );
}

// A report with no move (a try that failed, a wait): saved and sent like any other.
export function note(runId: string, report: Report, change?: (f: Facts) => void): Effect.Effect<void, never, Services> {
  return locked(runId, noteUnlocked(runId, report, change));
}

export function noteUnlocked(
  runId: string,
  report: Report,
  change?: (f: Facts) => void,
): Effect.Effect<void, never, Services> {
  return Effect.gen(function* noteUnlocked() {
    const d = yield* Deps;
    const run = loadWith(d, runId);
    if (!run) return;
    change?.(run.facts);
    const lanes = commit(d, yield* nowS, runId, run, [], report);
    yield* kickAll(runId, lanes);
  });
}

type Row = Omit<typeof effects.$inferInsert, 'id'>;

function commit(d: PipelineDeps, now: number, runId: string, run: Loaded, rows: Row[], report: Report): Set<Lane> {
  run.facts.reports += 1;
  const reported: Row = {
    runId,
    key: `${runId}-report-${run.facts.reports}`,
    lane: 'link',
    effect: { effect: 'report', report: reportOf(runId, now, run, report) },
    state: 'pending',
    at: now,
  };
  d.db.transaction((tx) => {
    tx.update(runs)
      .set(columnsOf(run, now, report.resumable))
      .where(eq(runs.runId, runId))
      .run();
    for (const r of [...rows, reported]) tx.insert(effects).values(r).onConflictDoNothing().run();
  });
  return new Set([...rows, reported].map((r) => r.lane));
}

function kickAll(runId: string, lanes: Set<Lane>): Effect.Effect<void, never, Jobs> {
  return Effect.gen(function* kickAll() {
    const jobs = yield* Jobs;
    for (const lane of lanes) yield* jobs.drain(runId, lane);
    yield* jobs.kick(runId);
  });
}

// What the run reports now: its stage, its PR, what it asks (the kind from its machine, the text from the move),
// where its chats halt, and what it can be resumed to.
function reportOf(
  runId: string,
  now: number,
  run: Loaded,
  report: Report,
): ReportInput & { seq: number; atMs: number } {
  const stage = stageOf(run.snapshot);
  const state = haltOf(run.snapshot);
  const asks = askOf(run.snapshot);
  const pr = run.facts.pr ?? undefined;
  return {
    runId,
    seq: run.facts.reports,
    stage,
    atMs: Math.round(now * 1000),
    detail: (report.detail ?? '').slice(0, 2000),
    ...(pr ? { pr } : {}),
    ...(asks === report.ask?.kind ? { ask: { kind: report.ask.kind, text: report.ask.text.slice(0, 4000) } } : {}),
    ...(report.picked !== undefined ? { picked: report.picked } : {}),
    ...(state ? { halt: report.halt ?? { state, why: run.snapshot.context.haltWhy.slice(0, 1000) } } : {}),
    ...(report.wait !== undefined ? { wait: report.wait } : {}),
    ...(report.resumable !== undefined ? { resumable: report.resumable } : {}),
  };
}

// The events only the owner's own action sends: what they owe a chat, they asked for.
const OWNERS: ReadonlySet<PipelineEvent['type']> = new Set([
  'nudged',
  'plan_answer',
  'answered',
  'resumed',
  'merge_answer',
]);

// The outbox rows an effect makes: a message into the run's chat is built now (the same text if it is done again) and
// moves that chat's turn, which refuses a message the run would send by itself (not `asked` by its owner) to a chat
// its owner stopped; the owner's Nudge of a run T3 would not take sends what it holds again, under the same keys.
function owedRows(
  d: PipelineDeps,
  now: number,
  runId: string,
  run: Loaded,
  e: Owes,
  hold: Hold | '',
  asked: boolean,
): Row[] {
  run.facts.owed += 1;
  const key = `${runId}-a${run.snapshot.context.attempt}-${e.effect}-${run.facts.owed}`;
  const halts = run.snapshot.context.halts;
  // a stop sent again after T3 refused one waits HALT_RETRY_S, doubling
  const due = e.effect === 'haltChats' && halts > 0 ? now + HALT_RETRY_S * 2 ** (halts - 1) : 0;
  const row = (owed: Owed): Row => ({ runId, key, lane: laneOf(owed), effect: owed, state: 'pending', due, at: now });
  if (e.effect === 'nudge' && hold === 'refused') {
    d.db
      .update(effects)
      .set({ state: 'pending', tries: 0, due: 0 })
      .where(and(eq(effects.runId, runId), eq(effects.state, 'held')))
      .run();
    return [];
  }
  if (e.effect === 'nudge' && run.facts.reviewBy === 'companion' && stageOf(run.snapshot) === 'reviewing') {
    // a companion review its owner stopped: the withdrawn hand-over goes, and the PR is handed over again
    d.db
      .delete(handovers)
      .where(and(eq(handovers.runId, runId), eq(handovers.state, 'withdrawn')))
      .run();
    return [row({ effect: 'startReview' })];
  }
  const text = messageOf(d, runId, run, e);
  if (text === undefined) return [row(e)];
  const thread = chatOf(run.snapshot, run.facts);
  if (!thread) return [];
  const turn = turnStep(restoreTurn(run.facts.turns[thread]), { type: asked ? 'nudge' : 'owe', key });
  if (!turn) return []; // its owner stopped the chat: the run sends nothing there by itself
  run.facts.turns[thread] = saveTurn(turn);
  return [row({ ...e, to: thread, text })];
}

// A companion review hand-over of this run that is still open or taken: withdrawn (the companion stops its chat).
export function withdrawReviews(runId: string): Effect.Effect<number, never, Deps> {
  return Effect.gen(function* withdrawReviews() {
    const d = yield* Deps;
    const now = yield* nowS;
    const open = d.db
      .select({ id: handovers.id, state: handovers.state })
      .from(handovers)
      .where(and(eq(handovers.runId, runId), inArray(handovers.state, ['open', 'taken'])))
      .all();
    for (const h of open) {
      const state = moveHandover(h.state, { type: 'withdraw' });
      d.db
        .update(handovers)
        .set({ state, problem: 'the run no longer wants it', answered: now })
        .where(eq(handovers.id, h.id))
        .run();
    }
    return open.length;
  });
}
