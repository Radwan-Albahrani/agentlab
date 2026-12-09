// A board's rows: the board with its pipeline and Linear settings, who is on it, the agents it was given, and what it
// holds as a whole (statuses, labels, projects, saved views, invitations). Reads only; a board's changes are the
// feature's rules (utils/boards.ts), made in their own transactions.
import type { BoardRole } from '@agentlab/core/docket-model';
import { and, eq, inArray } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Docket } from '../../entry/docket/base.ts';
import { boards, grants, invites, labels, members, projects, statuses, views } from './schema.ts';
import type { BoardRow, Level, StatusRow } from './types.ts';
import { boardsWhere } from './utils/rows.ts';

export type GrantRow = typeof grants.$inferSelect;
export type InviteRow = typeof invites.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type ViewRow = typeof views.$inferSelect;

export interface BoardsStore {
  byId(id: string): BoardRow | undefined;
  byKey(key: string): BoardRow | undefined; // as stored: keys are upper case
  // every board, or only those archived (or not)
  all(archived?: boolean): BoardRow[];
  roleOf(board: string, email: string): BoardRole | undefined; // a team board's member
  ownersOf(board: string): string[];
  membersOf(board: string): { email: string; role: BoardRole }[];
  invitesOf(board: string): InviteRow[];
  grantLevel(board: string, agent: string): Level | undefined;
  grantsOfBoard(board: string): GrantRow[];
  grantsOfAgent(agent: string): GrantRow[];
  statuses(board: string): StatusRow[];
  statusesOf(boards: string[]): StatusRow[];
  labels(board: string): { name: string; color: string }[];
  projects(board: string): ProjectRow[];
  views(board: string): ViewRow[];
}

export class BoardsRepository extends Context.Service<BoardsRepository, BoardsStore>()('docket/BoardsRepository') {
  static readonly layer = Layer.effect(
    BoardsRepository,
    Effect.map(Docket, ({ db }) => ({
      byId: (id) => boardsWhere(db, eq(boards.id, id))[0],
      byKey: (key) => boardsWhere(db, eq(boards.key, key))[0],
      all: (archived) => boardsWhere(db, archived === undefined ? undefined : eq(boards.archived, archived)),
      roleOf: (board, email) =>
        db
          .select({ role: members.role })
          .from(members)
          .where(and(eq(members.board, board), eq(members.email, email)))
          .get()?.role,
      ownersOf: (board) =>
        db
          .select({ email: members.email })
          .from(members)
          .where(and(eq(members.board, board), eq(members.role, 'owner')))
          .all()
          .map((r) => r.email),
      membersOf: (board) =>
        db.select({ email: members.email, role: members.role }).from(members).where(eq(members.board, board)).all(),
      invitesOf: (board) => db.select().from(invites).where(eq(invites.board, board)).all(),
      grantLevel: (board, agent) =>
        db
          .select({ level: grants.level })
          .from(grants)
          .where(and(eq(grants.board, board), eq(grants.agent, agent)))
          .get()?.level,
      grantsOfBoard: (board) => db.select().from(grants).where(eq(grants.board, board)).all(),
      grantsOfAgent: (agent) => db.select().from(grants).where(eq(grants.agent, agent)).all(),
      statuses: (board) => db.select().from(statuses).where(eq(statuses.board, board)).all(),
      statusesOf: (ids) => db.select().from(statuses).where(inArray(statuses.board, ids)).all(),
      labels: (board) =>
        db.select({ name: labels.name, color: labels.color }).from(labels).where(eq(labels.board, board)).all(),
      projects: (board) => db.select().from(projects).where(eq(projects.board, board)).all(),
      views: (board) => db.select().from(views).where(eq(views.board, board)).all(),
    })),
  );
}
