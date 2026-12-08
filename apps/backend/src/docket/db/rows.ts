// Boards and issues as the service works with them, read from and written to their columns and child tables: the only
// place that knows how an issue's assignee, pending start, labels, cycle, milestone and due day are stored, and how a
// board's pipeline and Linear settings and an issue's Linear link are. Everything else reads and writes these shapes.
import type { Actor } from '@agentlab/core/docket-model';
import { and, eq, inArray, notInArray, sql, type SQL } from 'drizzle-orm';
import { LINK_KEYS, linkOf, saveLink, saveSettings, settingsOfBoards, type IssueLink } from './linear.ts';
import type { Writer } from '../../utils/database.ts';
import {
  boardPipeline,
  boards,
  cycles,
  issueLabels,
  issueLinear,
  issues,
  labels,
  milestones,
  type Cycle,
  type LinearSettings,
  type PendingStart,
  type PipelineSettings,
} from './schema.ts';

export type { Writer };

export type BoardColumns = typeof boards.$inferSelect;
export type BoardRow = BoardColumns & { pipeline: PipelineSettings; linear: LinearSettings };

export type IssueColumns = typeof issues.$inferSelect;
export interface Milestone {
  id: string; // Linear's
  name: string;
}
export type IssueRow = Omit<
  IssueColumns,
  | 'project'
  | 'dueMs'
  | 'parent'
  | 'assigneeKind'
  | 'assigneePerson'
  | 'assigneeAgent'
  | 'assigneeCompanion'
  | 'startState'
  | 'startBy'
  | 'startMs'
  | 'startWhy'
  | 'startAbout'
  | 'startAboutWho'
  | 'cycle'
  | 'milestone'
> &
  IssueLink & {
    project: string; // '' : none
    due: string; // YYYY-MM-DD ('' : none)
    parent: string; // '' : none
    assignee: Actor | null;
    start: PendingStart | null;
    labels: string[]; // its labels' names, by name
    cycle: Cycle | null; // Linear's, read-only
    milestone: Milestone | null; // its project's in Linear, read-only
  };
export type IssueValues = Partial<Omit<IssueRow, 'id'>>;

export const DEFAULT_PIPELINE: PipelineSettings = {
  on: true,
  start: 'auto',
  plans: 'risky',
  merge: 'ask',
  rounds: 3,
  wip: 3,
  repo: '',
  agent: '',
  autoPickup: false,
};

export const NEW_LABEL_COLOR = '#bec2c8'; // Linear's light grey, for a name an issue brings that its board lacked

const byName = (a: string, b: string) => a.toLowerCase().localeCompare(b.toLowerCase());

// --- boards -------------------------------------------------------------------------------------------------------

function boardOf(
  row: { board: BoardColumns; pipeline: typeof boardPipeline.$inferSelect | null },
  linear: LinearSettings,
): BoardRow {
  const p = row.pipeline;
  const pipeline = p
    ? {
        on: p.on,
        start: p.start,
        plans: p.plans,
        merge: p.merge,
        rounds: p.rounds,
        wip: p.wip,
        repo: p.repo,
        agent: p.agent,
        autoPickup: p.autoPickup,
      }
    : DEFAULT_PIPELINE;
  return { ...row.board, pipeline, linear };
}

export function boardsWhere(db: Writer, where?: SQL): BoardRow[] {
  const rows = db
    .select({ board: boards, pipeline: boardPipeline })
    .from(boards)
    .leftJoin(boardPipeline, eq(boardPipeline.board, boards.id))
    .where(where)
    .all();
  const linear = settingsOfBoards(
    db,
    rows.map((r) => r.board.id),
  );
  return rows.map((r) => boardOf(r, linear.get(r.board.id) as LinearSettings));
}

export function boardById(db: Writer, id: string): BoardRow | undefined {
  return boardsWhere(db, eq(boards.id, id))[0];
}

export function insertBoard(db: Writer, row: BoardRow): void {
  const { pipeline, linear, ...columns } = row;
  db.insert(boards).values(columns).run();
  savePipeline(db, row.id, pipeline);
  saveSettings(db, row.id, linear);
}

export function savePipeline(db: Writer, board: string, pipeline: PipelineSettings): void {
  const values = { ...pipeline, agent: pipeline.agent ?? '', autoPickup: pipeline.autoPickup ?? false };
  db.insert(boardPipeline)
    .values({ board, ...values })
    .onConflictDoUpdate({ target: boardPipeline.board, set: values })
    .run();
}

// --- issues -------------------------------------------------------------------------------------------------------

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function dueMs(due: string): number | null {
  const m = DAY.exec(due);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

const dueOf = (ms: number | null): string => (ms === null ? '' : new Date(ms).toISOString().slice(0, 10));

function assigneeOf(c: IssueColumns): Actor | null {
  if (c.assigneeKind === 'person') return { kind: 'person', email: c.assigneePerson };
  if (c.assigneeKind !== 'agent') return null;
  return c.assigneeCompanion
    ? { kind: 'agent', agent: c.assigneeAgent, companion: c.assigneeCompanion }
    : { kind: 'agent', agent: c.assigneeAgent };
}

function startOf(c: IssueColumns): PendingStart | null {
  if (!c.startState) return null;
  const start: PendingStart = { state: c.startState, by: c.startBy, at: c.startMs, why: c.startWhy };
  return c.startAbout ? { ...start, about: { reason: c.startAbout, who: c.startAboutWho } } : start;
}

interface Joined {
  issue: IssueColumns;
  cycle: typeof cycles.$inferSelect | null;
  milestone: typeof milestones.$inferSelect | null;
  link: typeof issueLinear.$inferSelect | null;
}

// The columns an issue keeps as they are.
const PLAIN = [
  'board',
  'number',
  'title',
  'body',
  'status',
  'position',
  'priority',
  'estimate',
  'creator',
  'part',
  'approved',
  'archived',
  'created',
  'updated',
  'entered',
] as const satisfies readonly (keyof IssueColumns & keyof IssueRow)[];
type Plain = Pick<IssueColumns, (typeof PLAIN)[number]>;

// The plain values `from` holds (those it leaves undefined left out).
function plainOf(from: Partial<Plain>): Partial<Plain> {
  const out: Partial<Plain> = {};
  for (const key of PLAIN) if (from[key] !== undefined) Object.assign(out, { [key]: from[key] });
  return out;
}

function issueOf(row: Joined, names: string[]): IssueRow {
  const i = row.issue;
  const c = row.cycle;
  const m = row.milestone;
  return {
    ...(plainOf(i) as Plain),
    ...linkOf(row.link),
    id: i.id,
    project: i.project ?? '',
    due: dueOf(i.dueMs),
    parent: i.parent ?? '',
    assignee: assigneeOf(row.issue),
    start: startOf(row.issue),
    labels: names,
    cycle: c
      ? {
          id: c.linearId,
          number: c.number,
          name: c.name,
          starts: new Date(c.startsMs).toISOString(),
          ends: new Date(c.endsMs).toISOString(),
        }
      : null,
    milestone: m ? { id: m.linearId, name: m.name } : null,
  };
}

const CHUNK = 5000; // ids per query, well under SQLite's limit on variables

// The issues' labels' names, by issue.
export function labelNames(db: Writer, ids: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (let n = 0; n < ids.length; n += CHUNK) {
    const rows = db
      .select({ issue: issueLabels.issue, name: labels.name })
      .from(issueLabels)
      .innerJoin(labels, eq(labels.id, issueLabels.label))
      .where(inArray(issueLabels.issue, ids.slice(n, n + CHUNK)))
      .all();
    for (const r of rows) out.set(r.issue, [...(out.get(r.issue) ?? []), r.name]);
  }
  for (const list of out.values()) list.sort(byName);
  return out;
}

export function issuesWhere(db: Writer, where?: SQL): IssueRow[] {
  const rows = db
    .select({ issue: issues, cycle: cycles, milestone: milestones, link: issueLinear })
    .from(issues)
    .leftJoin(cycles, eq(cycles.id, issues.cycle))
    .leftJoin(milestones, eq(milestones.id, issues.milestone))
    .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
    .where(where)
    .orderBy(sql`"issues".rowid`) // as made, whichever index the query uses
    .all();
  const names = labelNames(
    db,
    rows.map((r) => r.issue.id),
  );
  return rows.map((r) => issueOf(r, names.get(r.issue.id) ?? []));
}

export function issueById(db: Writer, id: string): IssueRow | undefined {
  return issuesWhere(db, eq(issues.id, id))[0];
}

// The columns of the values that are columns of issues; labels, cycle and milestone are written by saveIssue.
function columnsOf(v: IssueValues): Partial<IssueColumns> {
  const { project, due, parent, assignee, start } = v;
  const out: Partial<IssueColumns> = plainOf(v);
  if (project !== undefined) out.project = project || null;
  if (due !== undefined) out.dueMs = dueMs(due);
  if (parent !== undefined) out.parent = parent || null;
  if (assignee !== undefined) {
    out.assigneeKind = assignee?.kind ?? '';
    out.assigneePerson = assignee?.kind === 'person' ? assignee.email : '';
    out.assigneeAgent = assignee?.kind === 'agent' ? assignee.agent : '';
    out.assigneeCompanion = assignee?.kind === 'agent' ? (assignee.companion ?? '') : '';
  }
  if (start !== undefined) {
    out.startState = start?.state ?? '';
    out.startBy = start?.by ?? '';
    out.startMs = start?.at ?? 0;
    out.startWhy = start?.why ?? '';
    out.startAbout = start?.about?.reason ?? '';
    out.startAboutWho = start?.about?.who ?? '';
  }
  return out;
}

// Linear's cycle on the board: kept once by Linear's id, its number, name and dates as Linear last had them.
function cycleId(db: Writer, board: string, cycle: Cycle | null): string | null {
  if (!cycle) return null;
  const values = {
    number: cycle.number,
    name: cycle.name,
    startsMs: Date.parse(cycle.starts) || 0,
    endsMs: Date.parse(cycle.ends) || 0,
  };
  const row = db
    .insert(cycles)
    .values({ id: newId(), board, linearId: cycle.id, ...values })
    .onConflictDoUpdate({ target: [cycles.board, cycles.linearId], set: values })
    .returning({ id: cycles.id })
    .get();
  return row.id;
}

function milestoneId(db: Writer, board: string, milestone: Milestone | null): string | null {
  if (!milestone) return null;
  const row = db
    .insert(milestones)
    .values({ id: newId(), board, linearId: milestone.id, name: milestone.name })
    .onConflictDoUpdate({ target: [milestones.board, milestones.linearId], set: { name: milestone.name } })
    .returning({ id: milestones.id })
    .get();
  return row.id;
}

// The board's labels of these names (any case), each made when the board lacks it.
export function labelIds(db: Writer, board: string, names: string[]): string[] {
  const ids: string[] = [];
  for (const name of names) {
    const known = db
      .select({ id: labels.id })
      .from(labels)
      .where(and(eq(labels.board, board), sql`lower(${labels.name}) = lower(${name})`))
      .get();
    const id = known?.id ?? newId();
    if (!known) db.insert(labels).values({ id, board, name, color: NEW_LABEL_COLOR }).run();
    ids.push(id);
  }
  return ids;
}

function saveLabels(db: Writer, issue: string, board: string, names: string[]): void {
  const ids = labelIds(db, board, names);
  db.delete(issueLabels)
    .where(and(eq(issueLabels.issue, issue), notInArray(issueLabels.label, ids)))
    .run();
  for (const label of ids) db.insert(issueLabels).values({ issue, label }).onConflictDoNothing().run();
}

export function insertIssue(db: Writer, row: IssueRow): void {
  const { id, board } = row;
  db.insert(issues)
    .values({
      ...columnsOf(row),
      id,
      board,
      number: row.number,
      title: row.title,
      status: row.status,
      position: row.position,
      creator: row.creator,
      created: row.created,
      updated: row.updated,
      entered: row.entered,
      cycle: cycleId(db, board, row.cycle),
      milestone: milestoneId(db, board, row.milestone),
    })
    .run();
  saveLabels(db, id, board, row.labels);
  saveLink(db, id, linkValues(row));
}

// The values of the Linear link the issue's values hold (those left undefined left out).
function linkValues(from: IssueValues): Partial<IssueLink> {
  const out: Partial<IssueLink> = {};
  for (const key of LINK_KEYS) if (from[key] !== undefined) Object.assign(out, { [key]: from[key] });
  return out;
}

// Changes the issue's values (any of them); `board`: the board it is on after the change.
export function saveIssue(db: Writer, id: string, values: IssueValues): void {
  const board =
    values.board ?? db.select({ board: issues.board }).from(issues).where(eq(issues.id, id)).get()?.board ?? '';
  const set: Partial<IssueColumns> = columnsOf(values);
  if (values.cycle !== undefined) set.cycle = cycleId(db, board, values.cycle);
  if (values.milestone !== undefined) set.milestone = milestoneId(db, board, values.milestone);
  if (Object.keys(set).length) db.update(issues).set(set).where(eq(issues.id, id)).run();
  if (values.labels !== undefined) saveLabels(db, id, board, values.labels);
  const link = linkValues(values);
  if (Object.keys(link).length) saveLink(db, id, link);
}

// The issue of a board that is Linear's issue `linearId`.
export function issueOfLinear(db: Writer, board: string, linearId: string): IssueRow | undefined {
  return issuesWhere(db, and(eq(issues.board, board), eq(issueLinear.linearId, linearId)))[0];
}

// A new row's id: 16 hex characters.
export function newId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
}
