// What a Docket run owes, as runs.db keeps it in its effects outbox: the run machine's effects, and its reports to the
// Docket service. Its lane says who does it, each lane in order: T3 (chats), GitHub and the service (the link).
import type { z } from 'zod';
import type { Effect } from '@/features/runs/machine.ts';
import type { toDocket } from '@agentlab/core/docket-link';

export const EFFECT_LANES = ['t3', 'gh', 'link'] as const;
export type Lane = (typeof EFFECT_LANES)[number];
// pending: not done yet (or tried and failed, `due` again later); done: it was; held: out of tries, the run is stuck
// until its owner's Nudge sends it again; dropped: the run moved on before it was needed
export const EFFECT_STATES = ['pending', 'done', 'held', 'dropped'] as const;
export type EffectState = (typeof EFFECT_STATES)[number];

export type ReportInput = z.output<typeof toDocket.report.input>;
// a message effect carries its chat (to) and its text, built when it was owed so it is the same however often sent
export type Owed =
  (Effect & { to?: string; text?: string }) | { effect: 'report'; report: ReportInput & { seq: number; atMs: number } };

export function laneOf(owed: Owed): Lane {
  if (owed.effect === 'report' || owed.effect === 'split') return 'link';
  if (owed.effect === 'prReady' || owed.effect === 'merge') return 'gh';
  return 't3'; // chat starts, messages and stops, and the companion's hand-overs
}
