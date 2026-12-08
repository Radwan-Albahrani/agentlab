// A companion's companion.db, read-only (the companion writes it all the time; its schema is
// @agentlab/platform/companion's): each read opens it, reads, and closes it. A database that is missing or can't be read
// right now reads as empty: the screens show the companion without its work rather than fail.
import { Database } from 'bun:sqlite';
import {
  channels,
  decisions,
  events,
  items,
  polls,
  pulls,
  tasks,
  thread,
  type ChannelData,
  type DecisionRow,
} from '@agentlab/platform/companion';
import { TaskKindFilter, TaskOutcome as TaskOutcomes } from '@agentlab/core/hub-companions';
import { and, asc, count, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { existsSync } from 'node:fs';
import { text as asText } from '../shapes.ts';

export const TASKS_SHOWN = 300;
export const EVENTS_SHOWN = 600;
export const POLLS_SHOWN = 20;
export const LINES_SHOWN = 400;

export type Json = Record<string, unknown>;

// A task card (the tasks table's columns but `updated`, by their column names) with its ledger and conversation.
export interface Task {
  id: string;
  title: string;
  kind: string;
  requester: string;
  status: string;
  waiting: string;
  outcome: string;
  started: string;
  ended: string;
  thread: string;
  slack: string;
  source: string;
  resumes_at: string;
  started_by: string;
  via: string;
  approved_by: string;
  party: string;
  phase: string;
  case_link: string;
  project: string;
  route_by: string;
  route_why: string;
  summary: string; // a long case, summarized ('' when none)
  copied: string; // '81/144': messages copied into the case's copy thread
  clearing: string; // '700/8685': an old copy thread being deleted
  items: Json[]; // its ledger, oldest first
  conversation: Json[]; // a case's thread as it stands in the chat app, oldest first
}

export interface EventRow {
  at: number;
  kind: string | null;
  title: string | null;
  task: string | null;
  to: string | null;
  detail: string | null;
  ok: boolean;
}

// What the companion's database holds, newest first.
export interface Board {
  tasks: Task[];
  events: EventRow[];
  polls: Json[];
  pulls: Json[];
  channels: Map<string, ChannelData>; // {app: its connection}
  decisions: DecisionRow[]; // on the owner now (one being acted on still counts), oldest first
  taskCount: number; // all its tasks, counted (`tasks` is the newest window)
}

export const EMPTY: Board = {
  tasks: [],
  events: [],
  polls: [],
  pulls: [],
  channels: new Map(),
  decisions: [],
  taskCount: 0,
};

export type CaseShow = 'you' | 'open' | 'all';
export const TASK_KINDS = TaskKindFilter.options;
export type TaskKind = (typeof TASK_KINDS)[number];
export const TASK_OUTCOMES = TaskOutcomes.options;
export type TaskOutcome = (typeof TASK_OUTCOMES)[number];
const OUTCOME: Record<Exclude<TaskOutcome, 'any'>, string[]> = {
  done: ['done'],
  failed: ['failed'],
  working: ['working', 'waiting', 'paused'],
};

export interface Case extends Task {
  open: boolean;
  needs_you: boolean;
}

export interface CasePage {
  counts: Record<CaseShow, number>;
  cases: Case[];
  total: number;
}

export interface TaskCounts {
  kind: Record<TaskKind, number>;
  outcome: Record<TaskOutcome, number>;
  who: { name: string; count: number }[]; // everyone who asked, over every task: you ('') first, then by name
}

export interface TaskPage {
  counts: TaskCounts;
  tasks: Task[];
  total: number;
  page: number;
}

type Db = SQLiteBunDatabase;

const CARD = {
  id: tasks.id,
  title: tasks.title,
  kind: tasks.kind,
  requester: tasks.requester,
  status: tasks.status,
  waiting: tasks.waiting,
  outcome: tasks.outcome,
  started: tasks.started,
  ended: tasks.ended,
  thread: tasks.thread,
  slack: tasks.slack,
  source: tasks.source,
  resumes_at: tasks.resumesAt,
  started_by: tasks.startedBy,
  via: tasks.via,
  approved_by: tasks.approvedBy,
  party: tasks.party,
  phase: tasks.phase,
  case_link: tasks.caseLink,
  project: tasks.project,
  route_by: tasks.routeBy,
  route_why: tasks.routeWhy,
  summary: tasks.summary,
  copied: tasks.copied,
  clearing: tasks.clearing,
};

// A case: someone else's conversation with the companion.
const CASES = inArray(tasks.party, ['colleague', 'errand']);
const ASKING = ['waiting_owner', 'waiting_answer'];
const OPEN = ['working', 'waiting_owner', 'waiting_answer', 'paused'];

// The cases a filter shows: needs you (asking you, or an item waiting on you), open (also working, or its DM copy
// still being made or cleared), or all.
function caseWhere(show: CaseShow): SQL {
  const waiting = sql`${tasks.id} in (select ${items.task} from ${items} where ${items.state} = 'awaiting_owner')`;
  if (show === 'you') return and(CASES, or(inArray(tasks.phase, ASKING), waiting)) ?? CASES;
  if (show === 'open') {
    // copied is '81/144': still filling while the halves differ
    const slash = sql`instr(${tasks.copied}, '/')`;
    const filling = sql`(${slash} > 0 and substr(${tasks.copied}, 1, ${slash} - 1) != substr(${tasks.copied}, ${slash} + 1))`;
    const busy = or(sql`${tasks.clearing} != ''`, filling);
    return and(CASES, or(inArray(tasks.phase, OPEN), waiting, busy)) ?? CASES;
  }
  return CASES;
}

export class CompanionDb {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  // One read of the database; `fallback` when there is none or it can't be read now (the companion holds a lock past
  // the timeout, or it was made by a companion older than the hub).
  read<T>(fallback: T, read: (db: Db, client: Database) => T): T {
    if (!existsSync(this.path)) return fallback;
    let client: Database | undefined;
    try {
      client = new Database(this.path, { readonly: true });
      client.run('pragma busy_timeout = 3000');
      return read(drizzle({ client }), client);
    } catch {
      return fallback;
    } finally {
      client?.close();
    }
  }

  // Everything list screens need (with `detail`, each task's ledger and conversation too).
  board(detail: boolean): Board {
    return this.read(EMPTY, (db, client) => ({
      tasks: readTasks(db, client, detail, undefined, TASKS_SHOWN, 0),
      events: readEvents(db),
      polls: readPolls(db),
      pulls: readPulls(db),
      channels: readChannels(db),
      decisions: db
        .select()
        .from(decisions)
        .where(inArray(decisions.state, ['waiting', 'deciding']))
        .orderBy(asc(decisions.at))
        .all()
        .map(decisionRow),
      taskCount: db.select({ n: count() }).from(tasks).get()?.n ?? 0,
    }));
  }

  // What waits for the owner's yes or no (and how the hub's answers turned out), oldest first.
  decisions(): DecisionRow[] {
    return this.read([], (db) => db.select().from(decisions).orderBy(asc(decisions.at)).all().map(decisionRow));
  }

  // The newest tasks whose title or asker holds every word (any case), without their ledger: the hub's search.
  find(words: string, limit: number): Task[] {
    return this.read([], (db, client) => {
      const text = sql`lower(${tasks.title} || ' ' || coalesce(${tasks.requester}, ''))`;
      const parts = words.split(/\s+/).filter(Boolean);
      const match = and(...parts.map((w) => sql`${text} like ${`%${escapeLike(w.toLowerCase())}%`} escape '\\'`));
      return readTasks(db, client, false, match, limit, 0);
    });
  }

  // A page of cases and every filter's count, read with COUNT queries (never every task).
  cases(show: CaseShow, limit: number): CasePage {
    const none: CasePage = { counts: { you: 0, open: 0, all: 0 }, cases: [], total: 0 };
    return this.read(none, (db, client) => {
      const counts = { you: 0, open: 0, all: 0 };
      for (const f of ['you', 'open', 'all'] as const) {
        counts[f] = db.select({ n: count() }).from(tasks).where(caseWhere(f)).get()?.n ?? 0;
      }
      const page = limit > 0 ? readTasks(db, client, true, caseWhere(show), Math.min(limit, 500), 0) : [];
      // each case's open and needs-you, by the filters' own SQL
      const flags = new Map(
        db
          .select({ id: tasks.id, open: sql<number>`${caseWhere('open')}`, you: sql<number>`${caseWhere('you')}` })
          .from(tasks)
          .where(
            inArray(
              tasks.id,
              page.map((t) => t.id),
            ),
          )
          .all()
          .map((r) => [r.id, [Boolean(r.open), Boolean(r.you)]] as const),
      );
      const out = page.map((t) => ({
        ...t,
        open: flags.get(t.id)?.[0] ?? false,
        needs_you: flags.get(t.id)?.[1] ?? false,
      }));
      return { counts, cases: out, total: counts[show] };
    });
  }

  // One task with its ledger and conversation, and the polls the companion page reads; undefined when there is none.
  task(id: string): [Task, Json[]] | undefined {
    return this.read(undefined, (db, client): [Task, Json[]] | undefined => {
      const [found] = readTasks(db, client, true, eq(tasks.id, id), 1, 0);
      return found ? [found, readPolls(db)] : undefined;
    });
  }

  // A page of tasks (of a kind, by how it went, asked by `who`: '' is the owner, undefined anyone) and every filter's
  // count over all of them, read with grouped COUNT queries.
  tasks(kind: TaskKind, outcome: TaskOutcome, who: string | undefined, page: number, limit: number): TaskPage {
    const none: TaskPage = {
      counts: {
        kind: { all: 0, task: 0, review: 0, errand: 0 },
        outcome: { any: 0, done: 0, failed: 0, working: 0 },
        who: [],
      },
      tasks: [],
      total: 0,
      page: 0,
    };
    return this.read(none, (db, client) => {
      const asker = sql<string>`coalesce(${tasks.requester}, '')`;
      const byKind = kind === 'all' ? [] : [eq(tasks.kind, kind)];
      const byOutcome = outcome === 'any' ? [] : [inArray(tasks.status, OUTCOME[outcome])];
      const byWho = who === undefined ? [] : [sql`${asker} = ${who}`];
      const countBy = (column: SQL | typeof tasks.kind, where: SQL[]): Map<string, number> =>
        new Map(
          db
            .select({ k: sql<string | null>`${column}`, n: count() })
            .from(tasks)
            .where(and(...where))
            .groupBy(column)
            .all()
            .map((r) => [String(r.k ?? ''), r.n]),
        );
      const kinds = countBy(tasks.kind, [...byOutcome, ...byWho]);
      const statuses = countBy(sql`${tasks.status}`, [...byKind, ...byWho]);
      const asked = countBy(asker, []);
      const sum = (m: Map<string, number>): number => [...m.values()].reduce((a, b) => a + b, 0);
      const counts: TaskCounts = {
        kind: {
          all: sum(kinds),
          task: kinds.get('task') ?? 0,
          review: kinds.get('review') ?? 0,
          errand: kinds.get('errand') ?? 0,
        },
        outcome: {
          any: sum(statuses),
          done: OUTCOME.done.reduce((a, s) => a + (statuses.get(s) ?? 0), 0),
          failed: OUTCOME.failed.reduce((a, s) => a + (statuses.get(s) ?? 0), 0),
          working: OUTCOME.working.reduce((a, s) => a + (statuses.get(s) ?? 0), 0),
        },
        who: [...asked.keys()]
          .sort((a, b) => Number(a !== '') - Number(b !== '') || caseless(a, b))
          .map((name) => ({ name, count: asked.get(name) ?? 0 })),
      };
      const total = counts.kind[kind];
      const at = limit > 0 ? Math.max(0, Math.min(page, Math.floor((total - 1) / limit))) : 0;
      const filters = [...byKind, ...byOutcome, ...byWho];
      const found =
        limit > 0 ? readTasks(db, client, false, filters.length ? and(...filters) : undefined, limit, at * limit) : [];
      return { counts, tasks: found, total, page: at };
    });
  }

  pull(id: string): Json | undefined {
    return this.read(undefined, (db) => {
      const p = db.select().from(pulls).where(eq(pulls.id, id)).get();
      return p ? pullRecord(p) : undefined;
    });
  }

  pollOpen(id: string): boolean {
    return this.read(
      false,
      (db) =>
        db
          .select({ id: polls.id })
          .from(polls)
          .where(and(eq(polls.id, id), eq(polls.open, true)))
          .get() !== undefined,
    );
  }

  // The case's thread was saved: there is something to copy again.
  hasThread(task: string): boolean {
    return this.read(
      false,
      (db) => db.select({ id: thread.id }).from(thread).where(eq(thread.task, task)).limit(1).get() !== undefined,
    );
  }

  // Which of these T3 chats are this companion's tasks'.
  t3Chats(chats: readonly string[]): Set<string> {
    if (!chats.length) return new Set();
    return this.read(
      new Set<string>(),
      (db) =>
        new Set(
          db
            .select({ chat: tasks.thread })
            .from(tasks)
            .where(inArray(tasks.thread, [...chats]))
            .all()
            .map((r) => r.chat),
        ),
    );
  }
}

function caseless(a: string, b: string): number {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// The newest cards (those `where` picks, after the newest `offset`); with `ledger`, each with its ledger items and its
// case's conversation (one query each for all of them).
function readTasks(
  db: Db,
  client: Database,
  ledger: boolean,
  where: SQL | undefined,
  limit: number,
  offset: number,
): Task[] {
  const q = db.select(CARD).from(tasks).$dynamic();
  const filtered = where ? q.where(where) : q;
  const rows = filtered.orderBy(desc(tasks.started), desc(tasks.id)).limit(limit).offset(offset).all();
  const ids = rows.map((r) => r.id);
  const ledgers = ledger ? readItems(db, ids) : new Map<string, Json[]>();
  const lines = ledger ? readLines(client, ids) : new Map<string, Json[]>();
  return rows.map((r) => {
    const card = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v ? String(v) : ''])) as Omit<
      Task,
      'items' | 'conversation'
    >;
    return { ...card, items: ledgers.get(r.id) ?? [], conversation: lines.get(r.id) ?? [] };
  });
}

// {task id: its ledger items, oldest first}: every message in and out and what waits on the owner.
function readItems(db: Db, taskIds: string[]): Map<string, Json[]> {
  const out = new Map<string, Json[]>();
  if (!taskIds.length) return out;
  const rows = db
    .select()
    .from(items)
    .where(inArray(items.task, taskIds))
    .orderBy(asc(items.task), asc(items.seq))
    .all();
  for (const it of rows) {
    const mine = out.get(it.task) ?? [];
    mine.push({ ...it.data, seq: it.seq, kind: it.kind, state: it.state, at: it.at });
    out.set(it.task, mine);
  }
  return out;
}

// {task id: its case's thread as it stands in the chat app, oldest first}: the newest LINES_SHOWN of each.
function readLines(client: Database, taskIds: string[]): Map<string, Json[]> {
  const out = new Map<string, Json[]>();
  if (!taskIds.length) return out;
  const marks = taskIds.map(() => '?').join(', ');
  const rows = client
    .query(
      `select task, at, data from (select task, at, data, row_number() over (partition by task order by at desc) as newest
       from thread where task in (${marks})) where newest <= ${LINES_SHOWN} order by task, at`,
    )
    .all(...taskIds) as { task: string; at: number; data: string | null }[];
  for (const r of rows) {
    const data = r.data ? (JSON.parse(r.data) as Json) : {};
    out.set(r.task, [...(out.get(r.task) ?? []), { ...data, at: r.at }]);
  }
  return out;
}

function readEvents(db: Db): EventRow[] {
  return db
    .select()
    .from(events)
    .orderBy(desc(events.at), desc(events.id))
    .limit(EVENTS_SHOWN)
    .all()
    .map((e) => ({
      at: e.at,
      kind: e.kind,
      title: e.title,
      task: e.task,
      to: e.to,
      detail: e.detail,
      ok: Boolean(e.ok),
    }));
}

// Open polls first, then the latest closed ones.
function readPolls(db: Db): Json[] {
  return db
    .select()
    .from(polls)
    .orderBy(desc(polls.open), desc(polls.closes))
    .limit(POLLS_SHOWN)
    .all()
    .map((p) => ({ ...p.data, id: p.id, task: p.task, open: Boolean(p.open), closes: p.closes }));
}

// Open pull requests, newest activity first.
function readPulls(db: Db): Json[] {
  return db.select().from(pulls).orderBy(desc(pulls.updated)).all().map(pullRecord);
}

function pullRecord(p: typeof pulls.$inferSelect): Json {
  return { ...p.data, id: p.id, repo: p.repo, number: p.number, updated: p.updated };
}

function readChannels(db: Db): Map<string, ChannelData> {
  return new Map(
    db
      .select()
      .from(channels)
      .all()
      .map((r) => [
        r.app,
        {
          app: r.app,
          state: r.state,
          detail: r.detail,
          since: r.since,
          link: r.link,
          features: r.features ?? [],
        },
      ]),
  );
}

function decisionRow(r: typeof decisions.$inferSelect): DecisionRow {
  const d = r.data;
  return {
    id: r.id,
    kind: r.kind,
    state: r.state,
    at: r.at,
    title: asText(d['title']),
    body: asText(d['body']),
    who: asText(d['who']),
    task: asText(d['task']),
    yes: asText(d['yes']),
    no: asText(d['no']),
    result: asText(d['result']),
    change: d['change'] === true,
  };
}
