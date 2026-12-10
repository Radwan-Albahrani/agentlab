// What a change answers: its message and, when it touched an issue, that issue's card as the person sees it now.
import type { Ctx } from '@/entry/docket/ctx.ts';
import { need, type PersonWho } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/types.ts';
import { card } from './view.ts';

export function acted(ctx: Ctx, who: PersonWho, message: string, issue: IssueRow | null) {
  if (!issue) return { message, issue: null };
  const fresh = ctx.issues.get(issue.id);
  const board = need(ctx, who, fresh, 'read');
  return { message, issue: card(ctx, fresh, board, who.email) };
}
