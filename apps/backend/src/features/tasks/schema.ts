// The tasks feature's tables in companion.db (kept by the companion, read by the hub): tasks, their ledger items, the lines
// of a case's thread and decisions. A column in the *_FIELDS lists of @agentlab/platform/companion holds a record's field
// (a nested value as JSON text); the migrations make the tables, which these describe.
import type { DecisionKind, DecisionState, ItemKind, ItemState, Phase, RouteBy } from '@agentlab/core/companion-model';
import type { TaskStatus } from '@agentlab/platform/companion';
import { secondsMs } from '@agentlab/platform/utils/seconds-column';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { PartyKind } from './utils/shapes.ts';

export type TaskKind = 'task' | 'errand' | 'review';

// A task: what the hub shows of it (its card) and, when the companion follows it (followed), the fields of its record
// under the names of TASK_FIELDS. Its ledger, review and decisions are rows of their own tables.
export const tasks = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<TaskKind>().notNull().default('task'),
    title: text('title').notNull().default(''),
    requester: text('requester').notNull().default(''),
    status: text('status').$type<TaskStatus>().notNull().default('working'),
    waiting: text('waiting').notNull().default(''),
    outcome: text('outcome').notNull().default(''),
    party: text('party').$type<PartyKind>().notNull().default('owner'),
    phase: text('phase').$type<Phase | ''>().notNull().default(''),
    threadId: text('thread_id').notNull().default(''),
    chatLink: text('chat_link').notNull().default(''),
    source: text('source').notNull().default(''),
    caseLink: text('case_link').notNull().default(''),
    project: text('project').notNull().default(''),
    routeBy: text('route_by').$type<RouteBy | ''>().notNull().default(''),
    routeWhy: text('route_why').notNull().default(''),
    startedBy: text('started_by').notNull().default(''),
    via: text('via').notNull().default(''),
    approvedBy: text('approved_by').notNull().default(''),
    summary: text('summary').notNull().default(''),
    copiedN: integer('copied_n'),
    copiedTotal: integer('copied_total'),
    clearingN: integer('clearing_n'),
    clearingTotal: integer('clearing_total'),
    resumesAtMs: integer('resumes_at_ms'),
    createdMs: integer('created_ms').notNull(),
    updatedMs: integer('updated_ms').notNull(),
    endedMs: integer('ended_ms'),
    followed: integer('followed', { mode: 'boolean' }).notNull().default(false),
    own_thread: text('own_thread'),
    own_title: text('own_title'),
    route: text('route'),
    channel: text('channel'),
    thread_ts: text('thread_ts'),
    outbox: text('outbox'),
    trigger_ts: text('trigger_ts'),
    line: text('line'),
    start: text('start'),
    burst_start: text('burst_start'),
    seen: text('seen'),
    step_from: text('step_from'),
    asked: text('asked'),
    prs: text('prs'),
    workers_said: integer('workers_said'),
    last_status: text('last_status'),
    last_status_ms: integer('last_status_ms'),
    quiet_since_ms: integer('quiet_since_ms'),
    options: text('options'),
    own_key: text('own_key'),
    moved: integer('moved'),
    audit: text('audit'),
    own_party: text('own_party'),
    case: text('case'),
    turn: text('turn'),
    own_phase: text('own_phase'),
    phases: text('phases'),
    items_rev: integer('items_rev'),
    question: integer('question'),
    paused: text('paused'),
    retry: text('retry'),
    preview: integer('preview'),
    seen_ts: text('seen_ts'),
    latest: text('latest'),
    ended: text('ended'),
    closed: text('closed'),
    poll: text('poll'),
    queue: text('queue'),
    down_since_ms: integer('down_since_ms'),
    own_source: text('own_source'),
    source_ch: text('source_ch'),
    source_im: integer('source_im'),
    source_thread: text('source_thread'),
    mirror: text('mirror'),
    owner_dm: text('owner_dm'),
    own_summary: text('own_summary'),
    headline: text('headline'),
    model: text('model'),
    escalated: text('escalated'),
    stop_cause: text('stop_cause'),
    pause_closed: text('pause_closed'),
  },
  (t) => [
    index('tasks_created').on(t.createdMs, t.id),
    index('tasks_party_phase').on(t.party, t.phase, t.createdMs),
    index('tasks_kind_status').on(t.kind, t.status),
    index('tasks_thread').on(t.threadId),
  ],
);

// What the hub shows of a task: its row's card columns. waiting: the owner's decision or answer it waits on, or 'signin'
// while paused for sign-in; startedBy: a name, '' for the owner; copied: messages copied into a case's copy thread of those
// in the colleague's (null outside cases); clearing: an old copy thread being deleted (null when none).
export type CardRow = Pick<
  typeof tasks.$inferSelect,
  | 'id'
  | 'kind'
  | 'title'
  | 'requester'
  | 'status'
  | 'waiting'
  | 'outcome'
  | 'party'
  | 'phase'
  | 'threadId'
  | 'chatLink'
  | 'source'
  | 'caseLink'
  | 'project'
  | 'routeBy'
  | 'routeWhy'
  | 'startedBy'
  | 'via'
  | 'approvedBy'
  | 'summary'
  | 'copiedN'
  | 'copiedTotal'
  | 'clearingN'
  | 'clearingTotal'
  | 'resumesAtMs'
  | 'createdMs'
  | 'endedMs'
>;

// One message of a case's thread as it stands in the chat app; id '<task key>|<message ts>', the message's fields under
// the names of LINE_FIELDS.
export const thread = sqliteTable(
  'thread',
  {
    id: text('id').primaryKey(),
    task: text('task').notNull(),
    at: secondsMs('at_ms').notNull(),
    updated: secondsMs('updated_ms'),
    ts: text('ts'),
    who: text('who'),
    kind: text('kind'),
    avatar: text('avatar'),
    app: text('app'),
    where: text('where'),
    text: text('text'),
    files: text('files'),
    state: text('state'),
    link: text('link'),
    side: text('side'),
    markup: text('markup'),
  },
  (t) => [index('thread_task').on(t.task, t.at)],
);

// A ledger item: every message in and out of a task and what waits on the owner; id '<task id>#<seq>', the item's other
// fields (its history among them) under the names of ITEM_FIELDS.
export const ledgerItems = sqliteTable(
  'ledger_items',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    kind: text('kind').$type<ItemKind>().notNull(),
    state: text('state').$type<ItemState>().notNull(),
    atMs: integer('at_ms').notNull(),
    updatedMs: integer('updated_ms').notNull(),
    by: text('by'),
    to: text('to'),
    label: text('label'),
    text: text('text'),
    files: text('files'),
    private: integer('private'),
    first: integer('first'),
    ts: text('ts'),
    card: text('card'),
    ref: text('ref'),
    side: integer('side'),
    attachments: text('attachments'),
    after: text('after'),
    action: text('action'),
    md: text('md'),
    post: text('post'),
    where: text('where'),
    msgs: text('msgs'),
    reply: text('reply'),
    details: text('details'),
    question: integer('question'),
    poll: text('poll'),
    raw_to: text('raw_to'),
    change: text('change'),
    note: text('note'),
    history: text('history'),
  },
  (t) => [index('ledger_items_task').on(t.taskId, t.seq), index('ledger_items_state').on(t.state, t.taskId)],
);

// Something waiting for the owner's yes or no, or how an answer from the hub turned out (kept a day).
export const decisions = sqliteTable(
  'decisions',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id').references(() => tasks.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<DecisionKind>().notNull(),
    state: text('state').$type<DecisionState>().notNull(),
    atMs: integer('at_ms').notNull(),
    title: text('title').notNull().default(''),
    body: text('body').notNull().default(''),
    who: text('who').notNull().default(''),
    yes: text('yes').notNull().default(''),
    no: text('no').notNull().default(''),
    result: text('result').notNull().default(''),
    change: integer('change', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [index('decisions_state').on(t.state, t.atMs)],
);
