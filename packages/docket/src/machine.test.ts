import { describe, expect, test } from 'bun:test';
import { createActor } from 'xstate';
import {
  agreesWithStages,
  askOf,
  moves,
  pipeline,
  stageOf,
  type PipelineEvent,
  type PipelineSettings,
} from './machine.ts';
import { STAGES } from './model.ts';

const SETTINGS: PipelineSettings = { plans: 'risky', merge: 'ask', rounds: 3 };

function run(events: PipelineEvent[], settings: Partial<PipelineSettings> = {}) {
  const actor = createActor(pipeline, { input: { settings: { ...SETTINGS, ...settings } } }).start();
  for (const e of events) actor.send(e);
  return actor.getSnapshot();
}

describe('the pipeline machine', () => {
  test('every move it makes is one the stages allow, and it knows every stage', () => {
    expect(agreesWithStages()).toBe(true);
    const states = new Set(Object.keys(pipeline.config.states ?? {}));
    expect(states).toEqual(new Set(Object.keys(STAGES)));
    expect(moves().length).toBeGreaterThan(20);
  });

  test('the whole run: plan, work, PR, review, a fix round, review, merge after the OK', () => {
    const snap = run([
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'changes' },
      { type: 'fixed' },
      { type: 'reviewed', verdict: 'approve' },
    ]);
    expect(stageOf(snap)).toBe('merge_ok');
    expect(askOf(snap)).toBe('merge');
    expect(snap.context.rounds).toBe(1);
    const done = run([
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'approve' },
      { type: 'merge_answer', yes: true },
      { type: 'merged' },
    ]);
    expect(stageOf(done)).toBe('merged');
    expect(done.status).toBe('done');
  });

  test('a risky plan waits for the OK; plans "always" always waits, "never" never', () => {
    expect(stageOf(run([{ type: 'begin' }, { type: 'planned', risky: true }]))).toBe('plan_ok');
    expect(askOf(run([{ type: 'begin' }, { type: 'planned', risky: true }]))).toBe('plan');
    expect(stageOf(run([{ type: 'begin' }, { type: 'planned', risky: false }], { plans: 'always' }))).toBe('plan_ok');
    expect(stageOf(run([{ type: 'begin' }, { type: 'planned', risky: true }], { plans: 'never' }))).toBe('working');
  });

  test('declining a plan stops the run; asking for a change plans again', () => {
    const asked = [{ type: 'begin' }, { type: 'planned', risky: true }] as PipelineEvent[];
    expect(stageOf(run([...asked, { type: 'plan_answer', yes: false, change: false }]))).toBe('stopped');
    expect(stageOf(run([...asked, { type: 'plan_answer', yes: false, change: true }]))).toBe('planning');
    expect(stageOf(run([...asked, { type: 'plan_answer', yes: true, change: false }]))).toBe('working');
  });

  test('after the fix rounds it blocks and asks, and the answer starts a new fix round', () => {
    const review = [
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
    ] as PipelineEvent[];
    const loop = [{ type: 'reviewed', verdict: 'changes' }, { type: 'fixed' }] as PipelineEvent[];
    const snap = run([...review, ...loop, { type: 'reviewed', verdict: 'changes' }], { rounds: 1 });
    expect(stageOf(snap)).toBe('blocked');
    expect(askOf(snap)).toBe('question');
    const answered = run([...review, ...loop, { type: 'reviewed', verdict: 'changes' }, { type: 'answered' }], {
      rounds: 1,
    });
    expect(stageOf(answered)).toBe('fixing');
    expect(answered.context.rounds).toBe(0);
  });

  test('a question goes back to where it was asked', () => {
    expect(stageOf(run([{ type: 'begin' }, { type: 'question' }, { type: 'answered' }]))).toBe('planning');
    const working = [{ type: 'begin' }, { type: 'planned', risky: false }] as PipelineEvent[];
    expect(stageOf(run([...working, { type: 'question' }, { type: 'answered' }]))).toBe('working');
  });

  test('auto-merge needs the low_risk setting, a low-risk check and a plan that was not risky', () => {
    const toMerge = [
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'approve' },
    ] as PipelineEvent[];
    expect(stageOf(run([...toMerge, { type: 'auto_merge', lowRisk: true }], { merge: 'low_risk' }))).toBe('merging');
    expect(stageOf(run([...toMerge, { type: 'auto_merge', lowRisk: false }], { merge: 'low_risk' }))).toBe('merge_ok');
    expect(stageOf(run([...toMerge, { type: 'auto_merge', lowRisk: true }], { merge: 'ask' }))).toBe('merge_ok');
    expect(askOf(run(toMerge, { merge: 'low_risk' }))).toBeNull();
  });

  test('no right to merge goes back to merge_ok, a merge on GitHub ends it; a no leaves it open', () => {
    const toMerge = [
      { type: 'begin' },
      { type: 'planned', risky: false },
      { type: 'pr_opened' },
      { type: 'review_started' },
      { type: 'reviewed', verdict: 'approve' },
    ] as PipelineEvent[];
    const failed = run([...toMerge, { type: 'merge_answer', yes: true }, { type: 'merge_failed' }]);
    expect(stageOf(failed)).toBe('merge_ok');
    expect(stageOf(run([...toMerge, { type: 'merge_answer', yes: false }]))).toBe('merge_ok');
    expect(stageOf(run([...toMerge, { type: 'merged' }]))).toBe('merged');
  });

  test('a stopped or failed run can only be queued again, as the next attempt', () => {
    const stopped = run([{ type: 'begin' }, { type: 'stop' }]);
    expect(stageOf(stopped)).toBe('stopped');
    const again = run([{ type: 'begin' }, { type: 'stop' }, { type: 'begin' }, { type: 'requeue' }]);
    expect(stageOf(again)).toBe('queued');
    expect(again.context.attempt).toBe(2);
    expect(stageOf(run([{ type: 'fail' }, { type: 'requeue' }]))).toBe('queued');
  });
});
