// Whose Linear's people are on a board.
import type { Ctx } from '@/entry/docket/ctx.ts';
import { saveSettings, type BoardRow, type LinearPerson } from '@/features/boards/index.ts';
import type { LinearApi } from '@/features/linear/linear.client.ts';
import { fresh } from './deps.ts';

// The key's own Linear user, asked once and kept: their issues are the key owner's on the board.
export async function meOf(ctx: Ctx, api: LinearApi, board: BoardRow): Promise<LinearPerson> {
  const kept = board.linear.me;
  if (kept) return kept;
  const me = await api.viewer();
  saveSettings(ctx.db, board.id, { ...fresh(ctx, board.id).linear, me });
  return me;
}

// Whose the key is on the board: who pasted it, else the board's owner.
export function keyOwner(board: BoardRow): string {
  return board.linear.by ?? board.owner;
}

// Someone of Linear's as the board knows them: the key's user is its owner, a member by their email; anyone else
// stays Linear's (undefined).
export function memberOf(ctx: Ctx, board: BoardRow, me: LinearPerson, id: string, email: string): string | undefined {
  if (id === me.id || (email && email === me.email)) return keyOwner(board);
  return email && ctx.boards.roleOn(board, email) ? email : undefined;
}

// Someone in Linear as Docket knows them: a member or a person of the cluster by email, else Linear's own person.
export type Author = { kind: 'person'; email: string } | { kind: 'linear'; id: string; name: string };

export function linearAuthor(ctx: Ctx, board: BoardRow, me: LinearPerson, name: string, email: string): Author {
  const someone = memberOf(ctx, board, me, '', email) ?? (email ? ctx.people.person(email)?.email : undefined);
  return someone ? { kind: 'person', email: someone } : { kind: 'linear', id: email || name, name };
}
