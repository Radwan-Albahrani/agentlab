// The boards as the rest of the service reads them: a board by its id or key, who is on it and what each person or
// agent may do there, and what a board holds as a whole (statuses, labels, projects, views). The rules that refuse a
// change are in utils/access.ts.
import type { BoardRole, StatusRole } from '@agentlab/core/docket-model';
import { compareStatuses } from '@agentlab/core/docket-rules';
import { Context, Effect, Layer } from 'effect';
import { Docket } from '../../entry/docket/base.ts';
import { BoardsRepository, type GrantRow, type InviteRow, type ProjectRow, type ViewRow } from './repository.ts';
import type { BoardRow, Level, StatusOf, StatusRow } from './types.ts';
import { ownerOf } from './utils/access.ts';
import { cap, lower } from './utils/levels.ts';

export interface BoardsApi {
  // by id, or by key (any case)
  find(ref: string): BoardRow | undefined;
  byId(id: string): BoardRow | undefined;
  // every board, or only the archived (or not archived) ones
  all(archived?: boolean): BoardRow[];
  // a private board is its person's alone; a team board's member has the role they were given
  roleOn(board: BoardRow, email: string): BoardRole | undefined;
  // what an agent may do on a whole board: its grant, capped by its owner's role there now
  agentLevel(board: BoardRow, agent: string): Level | undefined;
  // the boards a person is on, newest first
  boardsOf(email: string): { board: BoardRow; role: BoardRole }[];
  // the boards an agent sees whole (granted), with what it may do there
  agentBoards(agent: string): { board: BoardRow; level: Level }[];
  owners(board: BoardRow): string[];
  members(board: string): { email: string; role: BoardRole }[];
  invites(board: string): InviteRow[];
  grants(board: string): GrantRow[];
  statuses(board: string): StatusRow[];
  status(board: string, id: string): StatusRow | undefined;
  // a status by its id or its name (case aside)
  statusByRef(board: string, ref: string): StatusRow | undefined;
  roleStatus(board: string, role: StatusRole): StatusRow;
  // status() over these boards' statuses, read at once
  statusLookup(boards: string[]): StatusOf;
  labels(board: string): { name: string; color: string }[];
  projects(board: string): ProjectRow[];
  // the board's saved views a person sees: the shared ones and their own
  views(board: string, email: string): ViewRow[];
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

export class BoardsService extends Context.Service<BoardsService, BoardsApi>()('docket/BoardsService') {
  static readonly layer = Layer.effect(
    BoardsService,
    Effect.gen(function* boardsService() {
      const { cluster } = yield* Docket;
      const repo = yield* BoardsRepository;
      const roleOn = (board: BoardRow, email: string) =>
        board.kind === 'private'
          ? board.owner === email
            ? ('owner' as const)
            : undefined
          : repo.roleOf(board.id, email);
      const agentLevel = (board: BoardRow, agent: string) => {
        const owner = ownerOf({ cluster }, agent);
        if (!owner || board.archived) return undefined;
        return lower(repo.grantLevel(board.id, agent), cap(roleOn(board, owner)));
      };
      const statuses = (board: string) => repo.statuses(board).sort(compareStatuses);
      return {
        find: (ref) => {
          const key = ref.trim();
          return repo.byId(key) ?? repo.byKey(key.toUpperCase());
        },
        byId: (id) => repo.byId(id),
        all: (archived) => repo.all(archived),
        roleOn,
        agentLevel,
        boardsOf: (email) =>
          repo
            .all(false)
            .flatMap((board) => {
              const role = roleOn(board, email);
              return role ? [{ board, role }] : [];
            })
            .sort((a, b) => b.board.created - a.board.created),
        agentBoards: (agent) =>
          repo.grantsOfAgent(agent).flatMap((g) => {
            const board = repo.byId(g.board);
            const level = board ? agentLevel(board, agent) : undefined;
            return board && level ? [{ board, level }] : [];
          }),
        owners: (board) => (board.kind === 'private' ? [board.owner] : repo.ownersOf(board.id)),
        members: (board) => repo.membersOf(board),
        invites: (board) => repo.invitesOf(board),
        grants: (board) => repo.grantsOfBoard(board),
        statuses,
        status: (board, id) => repo.statuses(board).find((s) => s.id === id),
        statusByRef: (board, ref) => {
          const want = ref.trim().toLowerCase();
          return statuses(board).find((s) => s.id.toLowerCase() === want || s.name.toLowerCase() === want);
        },
        roleStatus: (board, role) => {
          const found = statuses(board).find((s) => s.role === role);
          if (!found) throw new Error(`board ${board} has no ${role} status`);
          return found;
        },
        statusLookup: (ids) => {
          const byId = new Map(repo.statusesOf(ids).map((s) => [s.id, s]));
          return (board, id) => {
            const s = byId.get(id);
            return s?.board === board ? s : undefined;
          };
        },
        labels: (board) => repo.labels(board).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())),
        projects: (board) => repo.projects(board).sort(byName),
        views: (board, email) =>
          repo
            .views(board)
            .filter((v) => v.shared || v.person === email)
            .sort(byName),
      };
    }),
  ).pipe(Layer.provide(BoardsRepository.layer));
}
