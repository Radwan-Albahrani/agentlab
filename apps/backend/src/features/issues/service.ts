// The issues as the rest of the service reads them: one by its id or identifier, the board's issues whose text holds
// some words, an issue's links and who follows it. The rules that decide a change are in utils/.
import { identifierOf } from '@agentlab/core/docket-model';
import type { SQL } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { DocketError } from '@/entry/docket/ctx.ts';
import { BoardsService } from '@/features/boards/index.ts';
import { IssuesRepository, type HistoryRow, type NewHistory } from './repository.ts';
import type { IssueRow, IssueValues, LinkRow } from './types.ts';

export interface IssuesApi {
  // by its id, or by its identifier (ENG-12) as a synced one, a numbered one or one that moved boards
  find(ref: string): IssueRow | undefined;
  // by its id; no such issue is a refusal
  get(id: string): IssueRow;
  byId(id: string): IssueRow | undefined;
  // the issues a condition holds for, in the order they were made
  where(condition?: SQL): IssueRow[];
  ofLinear(board: string, linearId: string): IssueRow | undefined;
  // the board's issues that are not archived, in the order they were made; those in these statuses
  live(board: string): IssueRow[];
  liveIn(board: string, statuses: string[]): IssueRow[];
  // the ids of all the board's issues, archived or not
  ofBoard(board: string): string[];
  // the relations of the board's issues, gone with the board
  dropRelations(board: string): void;
  // how many issues the board holds, archived or not
  count(board: string): number;
  // whether the agent has an issue on the board that is not archived
  hasOpenFor(board: string, agent: string): boolean;
  insert(row: IssueRow): void;
  save(id: string, values: IssueValues): void;
  // the board's live issues whose description or comments hold the words (titles and keys the page matches itself)
  search(board: string, words: string): string[];
  linksOf(issues: string[]): Map<string, LinkRow[]>;
  subscribed(issue: string, email: string): boolean;
  statusesUnder(parents: string[]): { parent: string; status: string }[];
  childrenOf(issue: string): string[];
  addHistory(entry: NewHistory): void;
  history(issue: string, limit: number): HistoryRow[];
  peers(board: string, status: string): { id: string; position: number; created: number }[];
  setPosition(id: string, position: number): void;
}

export class IssuesService extends Context.Service<IssuesService, IssuesApi>()('docket/IssuesService') {
  static readonly layer = Layer.effect(
    IssuesService,
    Effect.gen(function* issuesService() {
      const repo = yield* IssuesRepository;
      const boards = yield* BoardsService;
      return {
        find: (ref) => {
          const text = ref.trim();
          const byId = repo.byId(text);
          if (byId) return byId;
          const ident = identifierOf(text);
          if (!ident) return undefined;
          const synced = repo.ofKey(text.toUpperCase());
          if (synced) return synced;
          const board = boards.find(ident.key);
          const numbered = board ? repo.numbered(board.id, ident.number) : undefined;
          if (numbered) return numbered;
          const moved = repo.redirect(text.toUpperCase());
          return moved ? repo.byId(moved) : undefined;
        },
        get: (id) => {
          const row = repo.byId(id);
          if (!row) throw new DocketError('No such issue.', 404);
          return row;
        },
        byId: (id) => repo.byId(id),
        where: (condition) => repo.where(condition),
        ofLinear: (board, linearId) => repo.ofLinear(board, linearId),
        live: (board) => repo.live(board),
        liveIn: (board, statuses) => repo.liveIn(board, statuses),
        ofBoard: (board) => repo.ofBoard(board),
        dropRelations: (board) => {
          repo.dropRelations(board);
        },
        count: (board) => repo.count(board),
        hasOpenFor: (board, agent) => repo.hasOpenFor(board, agent),
        insert: (row) => {
          repo.insert(row);
        },
        save: (id, values) => {
          repo.save(id, values);
        },
        search: (board, words) => (words.trim() ? repo.search(board, words.trim()) : []),
        linksOf: (ids) => repo.linksOf(ids),
        subscribed: (issue, email) => repo.subscribed(issue, email),
        statusesUnder: (parents) => repo.statusesUnder(parents),
        childrenOf: (issue) => repo.childrenOf(issue),
        addHistory: (entry) => {
          repo.addHistory(entry);
        },
        history: (issue, limit) => repo.history(issue, limit),
        peers: (board, status) => repo.peers(board, status),
        setPosition: (id, position) => {
          repo.setPosition(id, position);
        },
      };
    }),
  ).pipe(Layer.provide(IssuesRepository.layer));
}
