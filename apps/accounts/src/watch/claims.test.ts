import { describe, expect, test } from 'bun:test';
import {
  CLAIM_STATES,
  claimMachine,
  freshClaim,
  moveClaim,
  restoreClaim,
  type ClaimContext,
  type ClaimEvent,
  type ClaimState,
} from './claim-machine.ts';
import { brokeBy, decide, measureOf, verdictOf } from './claims.ts';
import { Claim } from './spec.ts';

const EVENTS: ClaimEvent[] = [
  { type: 'arm', before: 420 },
  { type: 'unobservable', why: 'it changes an email template' },
  { type: 'read', role: 'measure', op: 'value', groups: { '': 400 }, samples: 10, minutes: 5, link: '' },
  { type: 'confirm', detail: 'dropped' },
  { type: 'fail', detail: 'slower' },
  { type: 'unconfirmed', detail: 'no real change' },
  { type: 'report', text: 'the index is not used' },
];

const MATRIX: [ClaimState, Partial<Record<ClaimEvent['type'], ClaimState>>][] = [
  ['proposed', { arm: 'watching', unobservable: 'not_observable' }],
  [
    'watching',
    {
      read: 'watching',
      confirm: 'confirmed',
      fail: 'failing',
      unconfirmed: 'not_confirmed',
      unobservable: 'not_observable',
    },
  ],
  ['confirmed', { read: 'confirmed', fail: 'failing' }],
  ['not_confirmed', { report: 'not_confirmed' }],
  ['failing', { read: 'failing', report: 'failing' }],
  ['not_observable', {}],
];

const at = (state: ClaimState, ctx: Partial<ClaimContext> = {}) =>
  restoreClaim(state, { ...freshClaim().context, ...ctx });

// Readings fed to a watching claim, then decided.
function fed(before: number | null, reads: Omit<Extract<ClaimEvent, { type: 'read' }>, 'type'>[]) {
  return reads.reduce((s, r) => moveClaim(s, { type: 'read', ...r }), moveClaim(freshClaim(), { type: 'arm', before }));
}

const perf = Claim.parse({
  id: 'board',
  kind: 'performance',
  text: 'speeds up the board query',
  unit: 'ms',
  samples: 100,
});
const feature = Claim.parse({ id: 'gift', kind: 'feature', text: 'adds the gift-card balance check', samples: 5 });
const fix = Claim.parse({ id: 'hook', kind: 'fix', text: 'fixes the duplicate webhook' });
const p95 = (value: number, samples: number) => ({
  role: 'measure' as const,
  op: 'value' as const,
  groups: { '': value },
  samples,
  minutes: 15,
  link: '',
});
const count = (role: 'measure' | 'uses' | 'errors', groups: Record<string, number>) => ({
  role,
  op: 'count' as const,
  groups,
  samples: 0,
  minutes: 15,
  link: 'https://logs.example.com/q/1',
});

describe('the claim machine', () => {
  test('it knows every state it keeps, and the matrix tries each', () => {
    expect(new Set(Object.keys(claimMachine.config.states ?? {}))).toEqual(new Set(CLAIM_STATES));
    expect(new Set(MATRIX.map(([s]) => s))).toEqual(new Set(CLAIM_STATES));
  });

  for (const [state, allowed] of MATRIX) {
    test(`${state}: takes only its events, each to its state`, () => {
      for (const event of EVENTS) {
        const target = allowed[event.type];
        if (target) expect([event.type, moveClaim(at(state), event).value]).toEqual([event.type, target]);
        else expect(() => moveClaim(at(state), event)).toThrow(`a claim ${state} cannot take ${event.type}`);
      }
    });
  }
});

describe('a performance claim', () => {
  test('confirmed when its p95 drops by its % with enough samples, after an hour of readings', () => {
    const s = fed(420, [p95(320, 40), p95(310, 40), p95(300, 40), p95(310, 40)]);
    expect(measureOf(perf, s.context)).toEqual({ before: 420, after: 310, unit: 'ms', samples: 160 });
    expect(decide(perf, 'watching', s.context, false)).toEqual({ type: 'confirm', detail: 'dropped: 420 ms → 310 ms' });
    const early = fed(420, [p95(300, 200)]); // 15 minutes in: not yet, however good
    expect(decide(perf, 'watching', early.context, false)).toBeNull();
  });

  test('not confirmed at the end when nothing really changed, or with too few samples', () => {
    const flat = fed(420, [p95(415, 40), p95(418, 40), p95(412, 40), p95(415, 40)]);
    expect(decide(perf, 'watching', flat.context, false)).toBeNull();
    expect(decide(perf, 'watching', flat.context, true)).toEqual({
      type: 'unconfirmed',
      detail: 'no real change: 420 ms → 415 ms',
    });
    const thin = fed(420, [p95(300, 5), p95(300, 5), p95(300, 5), p95(300, 5)]);
    expect(decide(perf, 'watching', thin.context, true)).toEqual({
      type: 'unconfirmed',
      detail: 'not enough samples (20): 420 ms → 300 ms',
    });
  });

  test('failing when clearly slower; with no usual from before it can only end not confirmed', () => {
    const slow = fed(420, [p95(610, 40), p95(600, 40), p95(620, 40), p95(610, 40)]);
    expect(decide(perf, 'watching', slow.context, false)).toEqual({ type: 'fail', detail: 'slower: 420 ms → 610 ms' });
    const blind = fed(null, [p95(300, 400)]);
    expect(decide(perf, 'watching', blind.context, false)).toBeNull();
    expect(decide(perf, 'watching', blind.context, true)?.type).toBe('unconfirmed');
  });
});

describe('a feature claim', () => {
  test('confirmed after its uses with no errors on its path; an error later still fails it', () => {
    const used = fed(null, [count('uses', { '': 3 }), count('uses', { '': 4 }), count('errors', {})]);
    expect(decide(feature, 'watching', used.context, false)).toEqual({
      type: 'confirm',
      detail: 'used 7× in production, no errors on its path',
    });
    const broke = moveClaim(moveClaim(used, { type: 'confirm', detail: '' }), {
      type: 'read',
      ...count('errors', { 'DrizzleQueryError on gift_cards.balance': 12 }),
    });
    expect(decide(feature, 'confirmed', broke.context, false)).toEqual({
      type: 'fail',
      detail: 'DrizzleQueryError on gift_cards.balance (12×)',
    });
  });

  test('not seen yet while unused; not confirmed when the window ends unused', () => {
    const idle = fed(null, [count('uses', { '': 0 })]);
    expect(decide(feature, 'watching', idle.context, false)).toBeNull();
    expect(decide(feature, 'watching', idle.context, true)).toEqual({
      type: 'unconfirmed',
      detail: 'not seen in production yet',
    });
  });
});

describe('a fix claim', () => {
  const hours = (n: number, per: number) =>
    Array.from({ length: n * 4 }, () => count('measure', { duplicate: per / 4 }));

  test('confirmed when its error falls to near zero against before, after an hour', () => {
    const gone = fed(15, hours(1, 0));
    expect(decide(fix, 'watching', gone.context, false)).toEqual({
      type: 'confirm',
      detail: 'down to near zero: 15/h → 0/h',
    });
  });

  test('failing when still happening at the end, not confirmed when only down, or when it never happened before', () => {
    expect(decide(fix, 'watching', fed(15, hours(4, 14)).context, true)).toEqual({
      type: 'fail',
      detail: 'still happening: 15/h → 14/h',
    });
    expect(decide(fix, 'watching', fed(15, hours(4, 4)).context, true)).toEqual({
      type: 'unconfirmed',
      detail: 'down, but not near zero: 15/h → 4/h',
    });
    expect(decide(fix, 'watching', fed(0, hours(4, 0)).context, true)).toEqual({
      type: 'unconfirmed',
      detail: 'it wasn’t happening before the release either',
    });
  });
});

describe('the verdict', () => {
  test('verified, partly or didn’t work, from the claims and what broke', () => {
    expect(verdictOf(['confirmed', 'confirmed'], false)).toBe('verified');
    expect(verdictOf([], false)).toBe('verified');
    expect(verdictOf(['confirmed', 'not_confirmed'], false)).toBe('partly');
    expect(verdictOf(['confirmed', 'not_observable'], false)).toBe('partly');
    expect(verdictOf(['confirmed', 'failing'], false)).toBe('failed');
    expect(verdictOf(['confirmed'], true)).toBe('failed');
  });

  test('something broke unless triage found it wasn’t this PR or was noise; a claim’s own hit is its claim', () => {
    expect(brokeBy([{ claim: '', fixContext: null }])).toBe(true);
    expect(
      brokeBy([
        { claim: '', fixContext: { verdict: 'not_ours' } },
        { claim: '', fixContext: { verdict: 'noise' } },
      ]),
    ).toBe(false);
    expect(brokeBy([{ claim: 'gift', fixContext: null }])).toBe(false);
  });
});
