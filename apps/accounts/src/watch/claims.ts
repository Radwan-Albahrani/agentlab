// The verdict at the end of a watch, from its claims' states (claim-machine.ts) and what broke.
import type { ClaimState, Verdict } from '@agentlab/contracts/watch';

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
