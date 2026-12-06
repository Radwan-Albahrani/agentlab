// Whether a PR did what it said, with no model: each claim's readings since release against the usual before it.
// performance: its measure drops by the claim's % with enough samples (and failing when clearly slower); feature: its
// path is used in production and nothing fails on it; fix: its error falls to near zero. A claim still unsettled when
// the window ends is not confirmed. The verdict at the end reads the claims and what broke.
import type { ClaimState, Verdict } from '@agentlab/contracts/watch';
import type { ClaimContext, ClaimEvent } from './claim-machine.ts';
import type { Claim } from './spec.ts';

export const NEAR_ZERO = 0.1; // a fix: its error at a tenth of the usual or less
export const STILL_THERE = 0.5; // a fix: its error at half the usual or more when the window ends: it didn't work
export const SETTLE_MIN = 60; // a performance or fix claim is decided early only after an hour of readings

export interface Measured {
  before: number | null;
  after: number | null;
  unit: string;
  samples: number;
}

function round(n: number): string {
  return n >= 10 || Number.isInteger(n) ? String(Math.round(n)) : n.toFixed(1);
}

const errorsOf = (c: ClaimContext) => Object.entries(c.errors).sort((a, b) => b[1] - a[1]);

// Its numbers before and after, as the card shows them.
export function measureOf(claim: Claim, c: ClaimContext): Measured {
  if (claim.kind === 'feature') return { before: null, after: c.uses, unit: 'uses', samples: c.uses };
  if (claim.kind === 'fix') {
    return { before: c.before, after: c.minutes ? (c.sum / c.minutes) * 60 : null, unit: '/h', samples: c.samples };
  }
  return { before: c.before, after: c.weight ? c.sum / c.weight : null, unit: claim.unit, samples: c.samples };
}

const unit = (u: string) => (u === '/h' ? '/h' : u ? ` ${u}` : '');
const pair = (m: Measured) =>
  `${m.before === null ? '?' : round(m.before)}${unit(m.unit)} → ${m.after === null ? '?' : round(m.after)}${unit(m.unit)}`;

// What its readings so far say: an event for its machine, or null while it waits for more.
export function decide(claim: Claim, state: ClaimState, c: ClaimContext, over: boolean): ClaimEvent | null {
  if (state !== 'watching' && !(state === 'confirmed' && claim.kind === 'feature')) return null;
  const m = measureOf(claim, c);
  if (claim.kind === 'feature') {
    const [top, n = 0] = errorsOf(c)[0] ?? [];
    const failures = Object.values(c.errors).reduce((a, b) => a + b, 0);
    if (failures > 0) return { type: 'fail', detail: top ? `${top} (${n}×)` : `${failures} errors on its path` };
    if (state === 'watching' && c.uses >= claim.samples)
      return { type: 'confirm', detail: `used ${round(c.uses)}× in production, no errors on its path` };
    if (state === 'watching' && over)
      return {
        type: 'unconfirmed',
        detail: c.uses ? `used only ${round(c.uses)}× so far` : 'not seen in production yet',
      };
    return null;
  }
  if (m.before === null || m.after === null) {
    if (!over) return null;
    return {
      type: 'unconfirmed',
      detail: m.before === null ? 'no usual to compare with from before the release' : 'no readings since release',
    };
  }
  const ready = c.minutes >= SETTLE_MIN;
  if (claim.kind === 'fix') {
    if (m.before <= 0)
      return over ? { type: 'unconfirmed', detail: 'it wasn’t happening before the release either' } : null;
    if (ready && m.after <= m.before * NEAR_ZERO) return { type: 'confirm', detail: `down to near zero: ${pair(m)}` };
    if (!over) return null;
    if (m.after >= m.before * STILL_THERE) return { type: 'fail', detail: `still happening: ${pair(m)}` };
    return { type: 'unconfirmed', detail: `down, but not near zero: ${pair(m)}` };
  }
  const enough = c.samples >= claim.samples || (c.samples === 0 && c.weight >= 12); // no sample count: 12 readings
  const dropped = m.after <= m.before * (1 - claim.drop / 100);
  const slower = m.after >= m.before * (1 + claim.drop / 100);
  if (enough && ready && dropped) return { type: 'confirm', detail: `dropped: ${pair(m)}` };
  if (enough && ready && slower) return { type: 'fail', detail: `slower: ${pair(m)}` };
  if (!over) return null;
  if (!enough)
    return { type: 'unconfirmed', detail: `not enough samples (${round(c.samples || c.weight)}): ${pair(m)}` };
  return { type: 'unconfirmed', detail: dropped ? `dropped: ${pair(m)}` : `no real change: ${pair(m)}` };
}

// Whether something new broke: a hit that is no claim's, unless triage found it wasn't this PR or was noise.
export function brokeBy(hits: { claim: string; fixContext: { verdict: string } | null }[]): boolean {
  return hits.some((h) => !h.claim && h.fixContext?.verdict !== 'not_ours' && h.fixContext?.verdict !== 'noise');
}

// The answer at the end: verified when every claim is confirmed and nothing new broke; didn't work when a claim failed
// or something it caused broke; else partly.
export function verdictOf(claims: ClaimState[], broke: boolean): Verdict {
  if (broke || claims.includes('failing')) return 'failed';
  return claims.every((s) => s === 'confirmed') ? 'verified' : 'partly';
}
