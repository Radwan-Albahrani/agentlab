// What a Docket run owes, as runs.db keeps it in its effects outbox: the run machine's effects, and its reports to the
// Docket service. Its lane says who does it, each lane in order: T3 (chats), GitHub and the service (the link).
import { z } from 'zod';
import { Effect } from '@/features/runs/machine.ts';
import { TIERS } from '@agentlab/core/models';
import { Climb } from './facts.ts';
import { toDocket } from '@agentlab/core/docket-link';

export const EFFECT_LANES = ['t3', 'gh', 'link', 'file'] as const; // file: apart, so it never holds reports back
export type Lane = (typeof EFFECT_LANES)[number];
// pending: not done yet (or tried and failed, `due` again later); done: it was; held: out of tries, the run is stuck
// until its owner's Nudge sends it again; dropped: the run moved on before it was needed
export const EFFECT_STATES = ['pending', 'done', 'held', 'dropped'] as const;
export type EffectState = (typeof EFFECT_STATES)[number];

export type ReportInput = z.output<typeof toDocket.report.input>;
// a message effect carries its chat (to) and its text, built when it was owed so it is the same however often sent.
// tier: the model its chat is switched to first; composed: the switch's outcome and the owner's comments are in the text
export const Sent = z.object({
  to: z.string().optional(),
  text: z.string().optional(),
  tier: z.enum(TIERS).optional(),
  climb: Climb.optional(), // why it is switched up (none: back to the run's normal tier)
  composed: z.boolean().optional(),
});
export type Sent = z.infer<typeof Sent>;
export const Owed = z.union([
  Effect.and(Sent),
  z.object({ effect: z.literal('file') }), // a followed run's issue, filed on the owner's board
  z.object({
    effect: z.literal('report'),
    report: toDocket.report.input.and(z.object({ seq: z.number(), atMs: z.number() })),
  }),
]);
export type Owed = z.infer<typeof Owed>;

export function laneOf(owed: Owed): Lane {
  if (owed.effect === 'file') return 'file';
  if (owed.effect === 'report' || owed.effect === 'split') return 'link';
  if (owed.effect === 'prReady' || owed.effect === 'merge') return 'gh';
  return 't3'; // chat starts, messages and stops, and the companion's hand-overs
}
