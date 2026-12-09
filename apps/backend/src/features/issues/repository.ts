// The issues' rows: an issue whole (its labels, cycle, milestone and Linear link joined in), its links, followers and
// history, and where it sits in its status. Writes are one row's; the rules that decide a change are in utils/.
import { and, count, desc, eq, inArray, or, type SQL } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Docket } from '../../entry/docket/base.ts';
import { history, issueLinear, issues, links, redirects, relations, subscribers } from './schema.ts';
import type { IssueRow, IssueValues, LinkRow } from './types.ts';
import { issuesWhere, insertIssue, saveIssue } from './utils/rows.ts';
import { searchMatch } from './utils/search.ts';

export type HistoryRow = typeof history.$inferSelect;
export type NewHistory = typeof history.$inferInsert;

export interface IssuesStore {
  byId(id: string): IssueRow | undefined;
  // the issues the condition holds for (all of them: none given), in the order they were made
  where(condition?: SQL): IssueRow[];
  ofLinear(board: string, linearId: string): IssueRow | undefined;
  // Linear's identifier (ENG-12) as the issue it is, a live one before an archived one
  ofKey(key: string): IssueRow | undefined;
  numbered(board: string, number: number): IssueRow | undefined;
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
  // the issue a key it had on a board it was moved from leads to
  redirect(key: string): string | undefined;
  insert(row: IssueRow): void;
  save(id: string, values: IssueValues): void;
  // the board's live issues whose title, description or comments hold the words
  search(board: string, words: string): string[];
  linksOf(issues: string[]): Map<string, LinkRow[]>;
  subscribed(issue: string, email: string): boolean;
  // the not archived issues under these, by parent: their statuses
  statusesUnder(parents: string[]): { parent: string; status: string }[];
  // its not archived sub-issues, by number
  childrenOf(issue: string): string[];
  addHistory(entry: NewHistory): void;
  history(issue: string, limit: number): HistoryRow[];
  // the issues in a status of a board that are not archived, with where they sit
  peers(board: string, status: string): { id: string; position: number; created: number }[];
  setPosition(id: string, position: number): void;
}

export class IssuesRepository extends Context.Service<IssuesRepository, IssuesStore>()('docket/IssuesRepository') {
  static readonly layer = Layer.effect(
    IssuesRepository,
    Effect.map(Docket, ({ db }) => ({
      byId: (id) => issuesWhere(db, eq(issues.id, id))[0],
      where: (condition) => issuesWhere(db, condition),
      ofLinear: (board, linearId) =>
        issuesWhere(db, and(eq(issues.board, board), eq(issueLinear.linearId, linearId)))[0],
      ofKey: (key) =>
        issuesWhere(db, eq(issueLinear.linearKey, key)).sort((a, b) => Number(a.archived) - Number(b.archived))[0],
      numbered: (board, number) => issuesWhere(db, and(eq(issues.board, board), eq(issues.number, number)))[0],
      live: (board) => issuesWhere(db, and(eq(issues.board, board), eq(issues.archived, false))),
      liveIn: (board, statuses) =>
        issuesWhere(db, and(eq(issues.board, board), eq(issues.archived, false), inArray(issues.status, statuses))),
      ofBoard: (board) =>
        db
          .select({ id: issues.id })
          .from(issues)
          .where(eq(issues.board, board))
          .all()
          .map((i) => i.id),
      dropRelations: (board) => {
        const ofBoard = db.select({ id: issues.id }).from(issues).where(eq(issues.board, board));
        db.delete(relations)
          .where(or(inArray(relations.issue, ofBoard), inArray(relations.to, ofBoard)))
          .run();
      },
      count: (board) => db.select({ n: count() }).from(issues).where(eq(issues.board, board)).get()?.n ?? 0,
      hasOpenFor: (board, agent) =>
        db
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.assigneeAgent, agent), eq(issues.board, board), eq(issues.archived, false)))
          .get() !== undefined,
      redirect: (key) => db.select().from(redirects).where(eq(redirects.key, key)).get()?.issue,
      insert: (row) => {
        insertIssue(db, row);
      },
      save: (id, values) => {
        saveIssue(db, id, values);
      },
      search: (board, words) =>
        db
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.board, board), eq(issues.archived, false), searchMatch(words)))
          .limit(500)
          .all()
          .map((r) => r.id),
      linksOf: (ids) => {
        const out = new Map<string, LinkRow[]>();
        const rows = db
          .select()
          .from(links)
          .where(and(inArray(links.issue, ids), eq(links.gone, false)))
          .all()
          .sort((a, b) => b.at - a.at);
        for (const l of rows) out.set(l.issue, [...(out.get(l.issue) ?? []), l]);
        return out;
      },
      subscribed: (issue, email) =>
        db
          .select()
          .from(subscribers)
          .where(and(eq(subscribers.issue, issue), eq(subscribers.email, email)))
          .get()?.on ?? false,
      statusesUnder: (parents) =>
        db
          .select({ parent: issues.parent, status: issues.status })
          .from(issues)
          .where(and(inArray(issues.parent, parents), eq(issues.archived, false)))
          .all()
          .flatMap((k) => (k.parent ? [{ parent: k.parent, status: k.status }] : [])),
      childrenOf: (issue) =>
        db
          .select({ id: issues.id, number: issues.number })
          .from(issues)
          .where(and(eq(issues.parent, issue), eq(issues.archived, false)))
          .all()
          .sort((a, b) => a.number - b.number)
          .map((k) => k.id),
      addHistory: (entry) => {
        db.insert(history).values(entry).run();
      },
      history: (issue, limit) =>
        db
          .select()
          .from(history)
          .where(eq(history.issue, issue))
          .orderBy(desc(history.at), desc(history.id))
          .limit(limit)
          .all(),
      peers: (board, status) =>
        db
          .select({ id: issues.id, position: issues.position, created: issues.created })
          .from(issues)
          .where(and(eq(issues.board, board), eq(issues.status, status), eq(issues.archived, false)))
          .all(),
      setPosition: (id, position) => {
        db.update(issues).set({ position }).where(eq(issues.id, id)).run();
      },
    })),
  );
}
