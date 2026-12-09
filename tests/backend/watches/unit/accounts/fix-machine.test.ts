import { describe, expect, test } from 'bun:test';
import {
  FIX_STATES,
  fixMachine,
  fixOver,
  fixState,
  freshFix,
  moveFix,
  restoreFix,
  type FixEvent,
  type FixState,
} from '#backend/src/features/watches/accounts/fix.machine.ts';

const PR = { repo: 'acme/api', number: 131, url: 'https://github.com/acme/api/pull/131' };

const EVENTS: FixEvent[] = [
  { type: 'verdict', verdict: 'ours', summary: 'the retry loop drops the idempotency key' },
  { type: 'covered', by: 'w1/broke/a', summary: 'the same retry bug' },
  { type: 'pr_opened', pr: PR, sha: 'f00d' },
  { type: 'reviewed', verdict: 'approve', url: 'https://github.com/acme/api/pull/131#review', sha: 'beef' },
  { type: 'review_skipped', why: 'no companion with a GitHub App' },
  { type: 'offered' },
  { type: 'merge', by: 'the owner', approval: 'signed' },
  { type: 'undo' },
  { type: 'run' },
  { type: 'merged' },
  { type: 'merge_failed', why: 'CI is failing' },
  { type: 'decline', by: 'the owner' },
  { type: 'failed', why: 'the chat ended without a PR' },
  { type: 'stopped', why: 'the watch was stopped' },
];

// a stopped watch dismisses every fix GitHub isn't merging yet
const STOP = { stopped: 'dismissed' } as const;

const MATRIX: [FixState, Partial<Record<FixEvent['type'], FixState>>][] = [
  ['triage', { verdict: 'drafting', covered: 'dismissed', failed: 'failed', ...STOP }],
  ['drafting', { pr_opened: 'pr_open', failed: 'failed', ...STOP }],
  ['pr_open', { reviewed: 'reviewed', review_skipped: 'reviewed', failed: 'failed', ...STOP }],
  ['reviewed', { offered: 'waiting_owner', ...STOP }],
  ['waiting_owner', { merge: 'merging', decline: 'declined', merged: 'merged', ...STOP }],
  ['merging', { run: 'merge_running', merge_failed: 'waiting_owner', undo: 'waiting_owner', ...STOP }],
  ['merge_running', { merged: 'merged', merge_failed: 'waiting_owner' }], // no undo, no stop: GitHub is merging it
  ['merged', {}],
  ['dismissed', {}],
  ['declined', {}],
  ['failed', {}],
];

const at = (state: FixState) => restoreFix(state, freshFix().context);

describe('the fix machine', () => {
  test('it knows every state it keeps, and the matrix tries each', () => {
    expect(new Set(Object.keys(fixMachine.config.states ?? {}))).toEqual(new Set(FIX_STATES));
    expect(new Set(MATRIX.map(([s]) => s))).toEqual(new Set(FIX_STATES));
  });

  for (const [state, allowed] of MATRIX) {
    test(`${state}: takes only its events, each to its state`, () => {
      for (const event of EVENTS) {
        const target = allowed[event.type];
        if (target) expect([event.type, fixState(moveFix(at(state), event))]).toEqual([event.type, target]);
        else expect(() => moveFix(at(state), event)).toThrow(`a fix ${state} cannot take ${event.type}`);
      }
    });
  }

  test('ours: drafted, opened, reviewed, offered, merged by the owner', () => {
    const merged = EVENTS.filter((e) =>
      ['verdict', 'pr_opened', 'reviewed', 'offered', 'merge', 'run', 'merged'].includes(e.type),
    ).reduce(moveFix, freshFix());
    expect([
      fixState(merged),
      merged.context.pr,
      merged.context.review,
      merged.context.by,
      merged.context.sha, // the commit the review saw, not the one the PR was opened with
      fixOver('merged'),
    ]).toEqual(['merged', PR, 'approve', 'the owner', 'beef', true]);
  });

  test('noise or not ours ends it dismissed; a refused merge goes back to the owner with why', () => {
    const noise = moveFix(freshFix(), { type: 'verdict', verdict: 'noise', summary: 'deploy chatter' });
    expect([fixState(noise), noise.context.verdict]).toEqual(['dismissed', 'noise']);
    expect(fixState(moveFix(freshFix(), { type: 'verdict', verdict: 'not_ours', summary: '' }))).toBe('dismissed');
    const covered = moveFix(freshFix(), { type: 'covered', by: 'w1/broke/a', summary: 'the same retry bug' });
    expect([fixState(covered), covered.context.verdict, covered.context.coveredBy]).toEqual([
      'dismissed',
      'ours',
      'w1/broke/a',
    ]);
    const back = moveFix(at('merge_running'), { type: 'merge_failed', why: 'CI is failing' });
    expect([fixState(back), back.context.why]).toEqual(['waiting_owner', 'CI is failing']);
  });
});
