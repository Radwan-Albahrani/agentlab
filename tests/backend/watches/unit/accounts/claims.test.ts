import { describe, expect, test } from 'bun:test';
import type { CheckVerdict } from '@agentlab/core/watch';
import {
  CLAIM_STATES,
  claimMachine,
  freshClaim,
  moveClaim,
  restoreClaim,
  type ClaimContext,
  type ClaimEvent,
  type ClaimState,
} from '#backend/src/features/watches/accounts/claim.machine.ts';
import { brokeBy, verdictOf } from '#backend/src/features/watches/accounts/utils/claims.ts';

const checked = (verdict: CheckVerdict, why = 'payment_failed is flat', at = 1): ClaimEvent => ({
  type: 'checked',
  verdict,
  why,
  evidence: [{ label: 'q', url: 'https://logs.example.com/q/1' }],
  at,
});

const EVENTS: ClaimEvent[] = [
  { type: 'arm' },
  { type: 'unobservable', why: 'it changes an email template' },
  checked('unclear'),
  { type: 'unconfirmed', detail: 'no check saw it working' },
  { type: 'report', text: 'the flag is off' },
];

const MATRIX: [ClaimState, Partial<Record<ClaimEvent['type'], ClaimState>>][] = [
  ['proposed', { arm: 'watching', unobservable: 'not_observable' }],
  ['watching', { checked: 'watching', unconfirmed: 'not_confirmed', unobservable: 'not_observable' }],
  ['confirmed', { checked: 'confirmed' }],
  ['not_confirmed', { report: 'not_confirmed' }],
  ['failing', { checked: 'failing', report: 'failing' }],
  ['not_observable', {}],
];

const at = (state: ClaimState, ctx: Partial<ClaimContext> = {}) =>
  restoreClaim(state, { ...freshClaim().context, ...ctx });

// A released claim through these checks' verdicts.
const through = (...verdicts: CheckVerdict[]) =>
  verdicts.reduce(
    (s, v, i) => moveClaim(s, checked(v, `check ${i + 1}`, i + 1)),
    moveClaim(freshClaim(), { type: 'arm' }),
  );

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

describe('a claim’s checks', () => {
  test('two checks in a row that saw it working confirm it; one between them that couldn’t tell starts over', () => {
    expect(through('working').value).toBe('watching');
    expect(through('working', 'working').value).toBe('confirmed');
    expect(through('working', 'unclear', 'working').value).toBe('watching');
    const s = through('working', 'working');
    expect([s.context.verdict, s.context.checkedAt, s.context.detail, s.context.evidence.length]).toEqual([
      'working',
      2,
      'check 2',
      1,
    ]);
  });

  test('a check that saw it not working fails it, even once confirmed', () => {
    expect(through('not_working').value).toBe('failing');
    expect(through('working', 'working', 'unclear', 'not_working').value).toBe('failing');
    expect(through('not_working', 'working').value).toBe('failing'); // a failing claim stays failing
  });

  test('three checks in a row that couldn’t tell: it can’t be checked', () => {
    expect(through('unclear', 'unclear').value).toBe('watching');
    expect(through('unclear', 'unclear', 'working', 'unclear').value).toBe('watching');
    const s = through('unclear', 'unclear', 'unclear');
    expect([s.value, s.context.detail]).toEqual(['not_observable', 'check 3']);
  });

  test('the window ending first: not confirmed, with why; the model’s look is kept', () => {
    const s = moveClaim(through('unclear'), { type: 'unconfirmed', detail: 'no check saw it working' });
    expect([s.value, s.context.detail]).toEqual(['not_confirmed', 'no check saw it working']);
    expect(moveClaim(s, { type: 'report', text: 'the flag is off' }).context.report).toBe('the flag is off');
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
