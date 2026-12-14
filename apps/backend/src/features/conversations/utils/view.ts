// What the hub, the digest and Needs you read of a conversation: its kind and its phase, from one place. A row of the
// tasks table and a task record both give the same facts.
import type { Phase as TaskPhase } from '@agentlab/core/companion-model';
import { kindOf, type Kind, type KindFacts } from './kinds.ts';
import { phaseOf, type Phase } from './phases.ts';

export interface ViewFacts extends KindFacts {
  phase: TaskPhase | '';
}

export interface View {
  kind: Kind;
  phase: Phase;
}

export function view(f: ViewFacts): View {
  return { kind: kindOf(f), phase: phaseOf(f.phase) };
}

// Does it wait on the owner, or has it gone wrong where they should look: what Needs you and the digest list.
export function needsYou(v: View): boolean {
  return v.phase === 'held' || v.phase === 'failed' || v.phase === 'stalled';
}
