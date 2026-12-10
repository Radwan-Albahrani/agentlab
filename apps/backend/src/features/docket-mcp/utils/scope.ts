// What the calling agent may see: the boards its owner gave it, the issues on them and the issues assigned to it.
import { eq } from 'drizzle-orm';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import { boardOf, issueLevel } from '@/entry/docket/legacy/boards.ts';
import { assignedTo, type AgentWho, type BoardRow, type Level } from '@/features/boards/index.ts';
import { issueFor } from '@/entry/docket/legacy/issues.ts';
import { issues, type IssueRow } from '@/features/issues/index.ts';
import { str, type Args } from './args.ts';

// An issue the agent may see: on a board it was given, or assigned to it.
export function issueOf(ctx: Ctx, who: AgentWho, args: Args, key = 'issue', needed: Level = 'read') {
  const ref = str(args, key);
  if (!ref) throw new DocketError(`Say which issue (${key}).`);
  try {
    return issueFor(ctx, who, ref, needed);
  } catch (error) {
    if (error instanceof DocketError && error.status === 404)
      throw new DocketError(`No issue ${ref} that you can see.`);
    throw error;
  }
}

// The issues the agent sees: every issue of its boards, and those assigned to it anywhere.
export function visible(ctx: Ctx, who: AgentWho): IssueRow[] {
  const ids = new Set(ctx.boards.agentBoards(who.agent).map((b) => b.board.id));
  return ctx.issues
    .where(eq(issues.archived, false))
    .filter((i) => ids.has(i.board) || (assignedTo(i, who.agent) && issueLevel(ctx, who, i, boardOf(ctx, i))));
}

// The boards the agent knows: those it was given, and those of issues assigned to it (as far as those go).
export function knownBoards(ctx: Ctx, who: AgentWho): { board: BoardRow; level: Level; whole: boolean }[] {
  const out = ctx.boards.agentBoards(who.agent).map((b) => ({ ...b, whole: true }));
  for (const i of visible(ctx, who)) {
    const board = boardOf(ctx, i);
    const level = issueLevel(ctx, who, i, board);
    const known = out.find((b) => b.board.id === i.board);
    if (known) {
      // an issue assigned to it can give it more than its grant on a board it was given
      if (level === 'work' && assignedTo(i, who.agent)) known.level = 'work';
    } else if (level) out.push({ board, level, whole: false });
  }
  return out;
}

export function boardsArg(ctx: Ctx, who: AgentWho, args: Args): BoardRow[] {
  const known = knownBoards(ctx, who);
  const ref = str(args, 'board');
  if (!ref) return known.map((b) => b.board);
  const board = ctx.boards.find(ref);
  const found = known.find((b) => b.board.id === board?.id);
  if (!found) throw new DocketError(`No board ${ref} that you can see: list_boards lists yours.`);
  return [found.board];
}

// Per board, or the one board's list itself when one was asked for.
export function perBoard(ctx: Ctx, who: AgentWho, args: Args, key: string, list: (b: BoardRow) => unknown[]) {
  const picked = boardsArg(ctx, who, args);
  if (str(args, 'board') && picked[0]) return { board: picked[0].key, [key]: list(picked[0]) };
  return { boards: picked.map((b) => ({ board: b.key, [key]: list(b) })) };
}

// The board an agent adds an issue to: the one it works on, or the one it names.
export function workBoard(ctx: Ctx, who: AgentWho, ref: string): BoardRow {
  const mine = knownBoards(ctx, who).filter((b) => b.level === 'work');
  if (ref) {
    const board = ctx.boards.find(ref);
    const found = mine.find((b) => b.board.id === board?.id);
    if (!found) throw new DocketError(`You can't add issues to ${ref}: list_boards lists your boards.`);
    return found.board;
  }
  if (mine.length !== 1) {
    throw new DocketError(
      mine.length
        ? 'Say which board (its key): list_boards lists them.'
        : 'No board to add issues to: your owner gives you one in Docket under the board’s Settings, Members, “Your agents here” (set Work), or assigns you an issue on a board where they can work.',
    );
  }
  return mine[0]?.board as BoardRow;
}
