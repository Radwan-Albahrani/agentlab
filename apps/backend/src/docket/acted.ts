// What a change answers: its message and, when it touched an issue, that issue's card as the person sees it now.
import { need, type IssueRow, type PersonWho } from './access.ts';
import type { Ctx } from '../entry/docket/ctx.ts';
import { get } from '../features/issues/index.ts';
import { card } from './shown.ts';

export function acted(ctx: Ctx, who: PersonWho, message: string, issue: IssueRow | null) {
  if (!issue) return { message, issue: null };
  const fresh = get(ctx, issue.id);
  const board = need(ctx, who, fresh, 'read');
  return { message, issue: card(ctx, fresh, board, who.email) };
}
