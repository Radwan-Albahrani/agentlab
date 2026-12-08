// Who may see and do what, decided here for every call: a person by their role on the board (a private board is its
// person's alone), an agent by what its owner granted it (never above the owner's own role) and the issues assigned
// to it. Admins see how much is on a board they are not on, never what.
import { actorKey, roleAtLeast, type Actor, type BoardRole } from '@agentlab/core/docket-model';
import { and, eq } from 'drizzle-orm';
import { DocketError, type Ctx } from './ctx.ts';
import { boards, grants, issues, members } from './db/schema.ts';

export type BoardRow = typeof boards.$inferSelect;
export type IssueRow = typeof issues.$inferSelect;
export type Level = 'read' | 'work'; // read: see, comment, react; work: also create, edit, move

export interface PersonWho {
  kind: 'person';
  email: string;
  admin: boolean;
}
export interface AgentWho {
  kind: 'agent';
  agent: string;
  owner: string;
  companion?: string; // speaking in a companion's role
}
export type Who = PersonWho | AgentWho;

export function actorOf(who: Who): Actor {
  if (who.kind === 'person') return { kind: 'person', email: who.email };
  return who.companion
    ? { kind: 'agent', agent: who.agent, companion: who.companion }
    : { kind: 'agent', agent: who.agent };
}

export function whoKey(who: Who): string {
  return actorKey(actorOf(who));
}

export function ownerOf(ctx: Ctx, agent: string): string | undefined {
  return ctx
    .cluster()
    .agents.find((a) => a.id === agent)
    ?.owner.toLowerCase();
}

export function agentsOf(ctx: Ctx, email: string): string[] {
  return ctx
    .cluster()
    .agents.filter((a) => a.owner.toLowerCase() === email)
    .map((a) => a.id);
}

export function findBoard(ctx: Ctx, ref: string): BoardRow | undefined {
  const key = ref.trim();
  return (
    ctx.db.select().from(boards).where(eq(boards.id, key)).get() ??
    ctx.db.select().from(boards).where(eq(boards.key, key.toUpperCase())).get()
  );
}

export function roleOn(ctx: Ctx, board: BoardRow, email: string): BoardRole | undefined {
  if (board.kind === 'private') return board.owner === email ? 'owner' : undefined;
  const row = ctx.db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.board, board.id), eq(members.email, email)))
    .get();
  return row?.role;
}

function cap(role: BoardRole | undefined): Level | undefined {
  if (role === undefined) return undefined;
  return roleAtLeast(role, 'member') ? 'work' : 'read';
}

function lower(a: Level | undefined, b: Level | undefined): Level | undefined {
  if (a === undefined || b === undefined) return undefined;
  return a === 'work' && b === 'work' ? 'work' : 'read';
}

// What an agent may do on a whole board: its grant, capped by its owner's role there now.
export function agentLevel(ctx: Ctx, board: BoardRow, agent: string): Level | undefined {
  const owner = ownerOf(ctx, agent);
  if (!owner || board.archived) return undefined;
  const grant = ctx.db
    .select({ level: grants.level })
    .from(grants)
    .where(and(eq(grants.board, board.id), eq(grants.agent, agent)))
    .get();
  return lower(grant?.level, cap(roleOn(ctx, board, owner)));
}

export function assignedTo(issue: IssueRow, agent: string): boolean {
  return issue.assignee?.kind === 'agent' && issue.assignee.agent === agent;
}

// What an agent may do on a board as a whole when it adds issues: its grant, or an issue assigned to it there worked as
// far as its owner's role goes (so an owner who left, or only reads, gives it nothing more).
export function agentWorkLevel(ctx: Ctx, board: BoardRow, agent: string): Level | undefined {
  const granted = agentLevel(ctx, board, agent);
  if (granted === 'work' || board.archived) return granted;
  const open = ctx.db
    .select()
    .from(issues)
    .where(and(eq(issues.board, board.id), eq(issues.archived, false)))
    .all();
  if (!open.some((i) => assignedTo(i, agent))) return granted;
  return cap(roleOn(ctx, board, ownerOf(ctx, agent) ?? '')) ?? granted;
}

// What `who` may do with one issue (undefined: they may not know it exists).
export function issueLevel(ctx: Ctx, who: Who, issue: IssueRow, board: BoardRow): Level | undefined {
  if (board.archived) return undefined;
  if (who.kind === 'person') return cap(roleOn(ctx, board, who.email));
  const onBoard = agentLevel(ctx, board, who.agent);
  if (onBoard === 'work' || !assignedTo(issue, who.agent)) return onBoard;
  // an issue assigned to it: it works it as far as its owner's role there goes, and loses it when the owner leaves
  return cap(roleOn(ctx, board, ownerOf(ctx, who.agent) ?? '')) ?? onBoard;
}

// A board for a person who needs at least `needed` on it; others are told it does not exist.
export function boardFor(ctx: Ctx, who: PersonWho, ref: string, needed: BoardRole): BoardRow {
  const board = findBoard(ctx, ref);
  const role = board && !board.archived ? roleOn(ctx, board, who.email) : undefined;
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
  const board = findBoard(ctx, ref);
  const role = board ? roleOn(ctx, board, who.email) : undefined;
  if (!board || !role) throw new DocketError('No such board.', 404);
  if (role !== 'owner') throw new DocketError('Only the board’s owners change that.', 403);
  return board;
}

export function boardOf(ctx: Ctx, issue: IssueRow): BoardRow {
  const board = ctx.db.select().from(boards).where(eq(boards.id, issue.board)).get();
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

// The boards a person is on (private ones are theirs), newest first.
export function boardsOf(ctx: Ctx, email: string): { board: BoardRow; role: BoardRole }[] {
  const out: { board: BoardRow; role: BoardRole }[] = [];
  for (const board of ctx.db.select().from(boards).where(eq(boards.archived, false)).all()) {
    const role = roleOn(ctx, board, email);
    if (role) out.push({ board, role });
  }
  return out.sort((a, b) => b.board.created - a.board.created);
}

// The boards an agent sees whole (granted), with what it may do there.
export function agentBoards(ctx: Ctx, agent: string): { board: BoardRow; level: Level }[] {
  const out: { board: BoardRow; level: Level }[] = [];
  for (const g of ctx.db.select().from(grants).where(eq(grants.agent, agent)).all()) {
    const board = ctx.db.select().from(boards).where(eq(boards.id, g.board)).get();
    const level = board ? agentLevel(ctx, board, agent) : undefined;
    if (board && level) out.push({ board, level });
  }
  return out;
}
