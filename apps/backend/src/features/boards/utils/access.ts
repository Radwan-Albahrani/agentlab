// Who may see and do what, decided here for every call: a person by their role on the board (a private board is its
// person's alone), an agent by what its owner granted it (never above the owner's own role) and the issues assigned
// to it. Admins see how much is on a board they are not on, never what.
import { actorKey, roleAtLeast, type Actor, type BoardRole } from '@agentlab/core/docket-model';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import type { IssueRow } from '@/features/issues/index.ts';
import type { BoardRow, Level, PersonWho, Who } from '@/features/boards/types.ts';
import { cap } from './levels.ts';

export function actorOf(who: Who): Actor {
  if (who.kind === 'person') return { kind: 'person', email: who.email };
  return who.companion
    ? { kind: 'agent', agent: who.agent, companion: who.companion }
    : { kind: 'agent', agent: who.agent };
}

export function whoKey(who: Who): string {
  return actorKey(actorOf(who));
}

interface Clustered {
  cluster: () => ClusterJson;
}

export function ownerOf(ctx: Clustered, agent: string): string | undefined {
  return ctx
    .cluster()
    .agents.find((a) => a.id === agent)
    ?.owner.toLowerCase();
}

export function agentsOf(ctx: Clustered, email: string): string[] {
  return ctx
    .cluster()
    .agents.filter((a) => a.owner.toLowerCase() === email)
    .map((a) => a.id);
}

export function assignedTo(issue: IssueRow, agent: string): boolean {
  return issue.assignee?.kind === 'agent' && issue.assignee.agent === agent;
}

// What `who` may do with one issue (undefined: they may not know it exists).
export function issueLevel(ctx: Ctx, who: Who, issue: IssueRow, board: BoardRow): Level | undefined {
  if (board.archived) return undefined;
  if (who.kind === 'person') return cap(ctx.boards.roleOn(board, who.email));
  const onBoard = ctx.boards.agentLevel(board, who.agent);
  if (onBoard === 'work' || !assignedTo(issue, who.agent)) return onBoard;
  // an issue assigned to it: it works it as far as its owner's role there goes, and loses it when the owner leaves
  return cap(ctx.boards.roleOn(board, ownerOf(ctx, who.agent) ?? '')) ?? onBoard;
}

// A board for a person who needs at least `needed` on it; others are told it does not exist.
export function boardFor(ctx: Ctx, who: PersonWho, ref: string, needed: BoardRole): BoardRow {
  const board = ctx.boards.find(ref);
  const role = board && !board.archived ? ctx.boards.roleOn(board, who.email) : undefined;
  if (!board || !role) throw new DocketError('No such board.', 404);
  if (!roleAtLeast(role, needed)) {
    throw new DocketError(
      needed === 'owner' ? 'Only the board’s owners change that.' : 'You can read this board, not change it.',
      403,
    );
  }
  return board;
}

// A board, archived or not, for one of its owners: archiving, restoring and deleting it are theirs alone.
export function ownedBoard(ctx: Ctx, who: PersonWho, ref: string): BoardRow {
  const board = ctx.boards.find(ref);
  const role = board ? ctx.boards.roleOn(board, who.email) : undefined;
  if (!board || !role) throw new DocketError('No such board.', 404);
  if (role !== 'owner') throw new DocketError('Only the board’s owners change that.', 403);
  return board;
}

export function boardOf(ctx: Ctx, issue: IssueRow): BoardRow {
  const board = ctx.boards.byId(issue.board);
  if (!board) throw new DocketError('No such issue.', 404);
  return board;
}

export function canRead(ctx: Ctx, who: Who, issue: IssueRow): boolean {
  return issueLevel(ctx, who, issue, boardOf(ctx, issue)) !== undefined;
}

// Throws unless `who` has `needed` on the issue: unknown is 404 (it may not be theirs to know), too little is 403.
export function need(ctx: Ctx, who: Who, issue: IssueRow, needed: Level): BoardRow {
  const board = boardOf(ctx, issue);
  const level = issueLevel(ctx, who, issue, board);
  if (!level) throw new DocketError('No such issue.', 404);
  if (needed === 'work' && level !== 'work') {
    throw new DocketError(
      who.kind === 'person'
        ? 'You can read and comment on this board, not change it.'
        : 'Your owner gave you this board to read: you can comment, not change it.',
      403,
    );
  }
  return board;
}
