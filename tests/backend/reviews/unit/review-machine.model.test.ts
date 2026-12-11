// The review and stack machines, model-based: each is walked once, and the moves it has are exactly the table of
// allowed moves the hand-made table class held before they became XState machines.
import { describe, expect, test } from 'bun:test';
import { applyState, IllegalStateError, statesOf } from '@agentlab/platform/utils/machine';
import { expectRefusals, sorted, targets, walk, type Moves } from '#tests/support/machine-model.ts';
import { moveReview, REVIEW, STACK, type ReviewState } from '#backend/src/features/reviews/review.machine.ts';

// the old tables: state -> the states it could move to
const OLD_REVIEW = {
  queued: ['reviewing', 'failed', 'stopped'],
  approved: ['approved', 'changes'],
  changes: ['approved', 'changes'],
  reviewing: ['waiting', 'paused', 'approved', 'changes', 'failed', 'stopped', 'asked'],
  waiting: ['reviewing', 'paused', 'approved', 'changes', 'failed', 'stopped', 'asked'],
  paused: ['reviewing', 'waiting', 'approved', 'changes', 'failed', 'stopped', 'asked'],
  asked: ['reviewing', 'waiting', 'paused', 'approved', 'changes', 'failed', 'stopped'],
  failed: ['reviewing', 'waiting', 'paused', 'approved', 'changes', 'stopped', 'asked'],
  stopped: ['reviewing', 'waiting', 'paused', 'approved', 'changes', 'failed', 'asked'],
};
const OLD_STACK = { reviewing: ['done', 'stopped'], done: [], stopped: [] };

// a review's events: each named for where it goes
const REVIEW_EVENTS: Record<string, string> = {
  review: 'reviewing',
  wait: 'waiting',
  pause: 'paused',
  ask: 'asked',
  approve: 'approved',
  request_changes: 'changes',
  fail: 'failed',
  stop: 'stopped',
};

describe('the review machine', () => {
  const moves = walk(REVIEW);

  test('it names the states the old table did, and its moves are exactly the old ones', () => {
    expect(statesOf(REVIEW).sort()).toEqual(Object.keys(OLD_REVIEW).sort());
    expect(targets(moves)).toEqual(sorted(OLD_REVIEW));
  });

  test('every event goes where its name says, and nothing else', () => {
    for (const on of Object.values(moves)) {
      for (const [type, to] of Object.entries(on)) expect(REVIEW_EVENTS[type]).toBe(to);
    }
    expect(moves['queued']).toEqual({ review: 'reviewing', fail: 'failed', stop: 'stopped' });
    expect(moves['approved']).toEqual({ approve: 'approved', request_changes: 'changes' });
  });

  test('every other event is refused, and a state it does not name is too', () => {
    expectRefusals(REVIEW, moves);
  });

  test('moveReview moves a stored state to the state asked for, as the old to() did', () => {
    for (const [from, to] of Object.entries(OLD_REVIEW)) {
      for (const next of Object.keys(OLD_REVIEW) as ReviewState[]) {
        if (to.includes(next)) expect(moveReview(from, next)).toBe(next);
        else expect(() => moveReview(from, next)).toThrow(IllegalStateError);
      }
    }
    expect(() => moveReview(undefined, 'reviewing')).toThrow(IllegalStateError);
  });
});

describe('the stack machine', () => {
  const moves: Moves = walk(STACK);

  test('it names the states the old table did, and its moves are exactly the old ones', () => {
    expect(statesOf(STACK).sort()).toEqual(Object.keys(OLD_STACK).sort());
    expect(targets(moves)).toEqual(sorted(OLD_STACK));
    expect(moves).toEqual({ reviewing: { finish: 'done', stop: 'stopped' }, done: {}, stopped: {} });
  });

  test('every other event is refused, and a stack that ended takes nothing', () => {
    expectRefusals(STACK, moves);
    expect(applyState(STACK, 'reviewing', { type: 'stop' })).toBe('stopped');
    expect(() => applyState(STACK, 'stopped', { type: 'finish' })).toThrow(IllegalStateError);
  });
});
