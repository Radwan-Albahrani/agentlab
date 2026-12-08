// A Linear state and a board's status told apart: the type one has for the other.
import type { StatusType } from '@agentlab/core/docket-model';
import type { BoardRow } from '../../../docket/access.ts';
import type { Ctx } from '../../../entry/docket/ctx.ts';
import { statusesOf, type StatusRow } from '../../boards/index.ts';
import type { LinearStateRow } from '../linear.client.ts';

// A Linear state's type as a status's: triage is backlog, a duplicate is canceled (closed: never open work).
export function typeOf(linear: string): StatusType {
  if (linear === 'triage') return 'backlog';
  if (linear === 'duplicate') return 'canceled';
  return (['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const).find((t) => t === linear) ?? 'backlog';
}

export function statusFor(ctx: Ctx, board: BoardRow, state: { id: string; type: string }): string {
  const all = statusesOf(ctx, board.id);
  return (
    (
      all.find((s) => s.linear === state.id) ??
      all.find((s) => s.type === typeOf(state.type) && s.role) ??
      all.find((s) => s.type === typeOf(state.type)) ??
      all[0]
    )?.id ?? ''
  );
}

// The Linear state a status is pushed as: the one it is linked to, else one of the same name, else the first of its
// exact Linear type (Backlog never lands in Triage), else the first that pulls back as its type.
export function linearStateOf(status: StatusRow, states: LinearStateRow[]): LinearStateRow | undefined {
  const ordered = [...states].sort((a, b) => a.position - b.position);
  const name = status.name.trim().toLowerCase();
  return (
    ordered.find((s) => s.id === status.linear) ??
    ordered.find((s) => s.name.trim().toLowerCase() === name && typeOf(s.type) === status.type) ??
    ordered.find((s) => s.type === status.type) ??
    ordered.find((s) => typeOf(s.type) === status.type)
  );
}
