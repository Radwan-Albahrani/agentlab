// The companion <-> hub contract: every table of companion.db (the companion writes, the hub reads) and config.db (the
// hub writes, the companion reads), with the shapes of their JSON columns. Folder <data>/companions/<name>/.
import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type {
  ChannelState,
  DecisionKind,
  DecisionState,
  ItemKind,
  ItemState,
  Phase,
  RouteBy,
} from '@agentlab/core/companion-model';

export type TaskStatus = 'working' | 'waiting' | 'paused' | 'done' | 'failed' | 'stopped';
export type TaskKind = 'task' | 'errand' | 'review';
export type PartyKind = 'owner' | 'colleague' | 'errand';

export type Json = Record<string, unknown>;

// --- companion.db -----------------------------------------------------------------------------------------------

// Something that happened, for the hub's activity: append-only.
export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey(),
    at: real('at').notNull(),
    kind: text('kind'),
    title: text('title'),
    task: text('task'),
    to: text('to'),
    detail: text('detail'),
    ok: integer('ok', { mode: 'boolean' }).notNull().default(true),
  },
  (t) => [index('events_at').on(t.at), index('events_kind').on(t.kind, t.at)],
);

// A task: what the hub shows of it as columns, and the companion's own working record of it (null for a task only
// kept as history). Its ledger, review and decisions are rows of their own tables.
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
    record: text('record', { mode: 'json' }).$type<Json>(),
  },
  (t) => [
    index('tasks_created').on(t.createdMs, t.id),
    index('tasks_party_phase').on(t.party, t.phase, t.createdMs),
    index('tasks_kind_status').on(t.kind, t.status),
    index('tasks_thread').on(t.threadId),
  ],
);

// One message of a case's thread as it stands in the chat app; id '<task key>|<message ts>'.
export const thread = sqliteTable(
  'thread',
  {
    id: text('id').primaryKey(),
    task: text('task').notNull(),
    at: real('at').notNull(),
    data: text('data', { mode: 'json' }).$type<LineData>().notNull(),
    updated: real('updated'),
  },
  (t) => [index('thread_task').on(t.task, t.at)],
);

// A ledger item: every message in and out of a task and what waits on the owner; id '<task id>#<seq>', data the
// item's other fields (its history among them).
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
    data: text('data', { mode: 'json' }).$type<Json>().notNull(),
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

// The pull request a review task reviews and what it published: one per review task.
export const reviews = sqliteTable('reviews', {
  taskId: text('task_id')
    .primaryKey()
    .references(() => tasks.id, { onDelete: 'cascade' }),
  reviewId: text('review_id'),
  repo: text('repo'),
  number: integer('number'),
  url: text('url'),
  head: text('head'),
  installation: integer('installation'),
  rereview: text('rereview'),
  author: text('author'),
  title: text('title'),
  askedBy: text('asked_by', { mode: 'json' }).$type<string[]>(),
  published: text('published'),
  summary: text('summary'),
  plan: text('plan', { mode: 'json' }).$type<Json>(),
  counts: text('counts', { mode: 'json' }).$type<Json>(),
  detail: text('detail', { mode: 'json' }).$type<Json>(),
});

// The companion's settings, one row per setting: the one place they are kept (settings.json is a copy of them).
// version: the change that last wrote it; the newest is the settings' version.
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<unknown>().notNull(),
  version: integer('version').notNull(),
  updatedMs: integer('updated_ms').notNull(),
  by: text('by').notNull().default(''),
});

// One chat app of the companion and its connection: replaced when changed.
export const channels = sqliteTable('channels', {
  app: text('app').primaryKey(),
  state: text('state').$type<ChannelState>().notNull(),
  detail: text('detail').notNull().default(''),
  since: real('since').notNull(),
  link: text('link').notNull().default(''),
  updated: real('updated'),
  features: text('features', { mode: 'json' }).$type<Field[]>(),
});

// A poll the companion runs.
export const polls = sqliteTable('polls', {
  id: text('id').primaryKey(),
  task: text('task').notNull(),
  open: integer('open', { mode: 'boolean' }).notNull(),
  closes: real('closes'),
  data: text('data', { mode: 'json' }).$type<Json>().notNull(),
  updated: real('updated'),
});

// An open pull request the companion can review: the list is replaced on each re-read.
export const pulls = sqliteTable('pulls', {
  id: text('id').primaryKey(),
  repo: text('repo').notNull(),
  number: integer('number').notNull(),
  updated: text('updated').notNull(),
  data: text('data', { mode: 'json' }).$type<Json>().notNull(),
});

// The companion's own state, one JSON document per key; the hub ignores it.
export const store = sqliteTable('store', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<unknown>().notNull(),
  updated: real('updated'),
});

// What this database's TS migrations did (one row per one-time step), beside Drizzle's own table.
export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  at: real('at').notNull(),
});

// --- config.db (the hub writes, the companion reads; rollback journal, so a read-only reader needs no -shm) ----------

export const channelSettings = sqliteTable(
  'channel_settings',
  {
    app: text('app').primaryKey(),
    home: integer('home', { mode: 'boolean' }).notNull().default(false),
    paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
    updated: real('updated').notNull(),
    by: text('by').notNull().default(''),
  },
  (t) => [
    uniqueIndex('channel_settings_home')
      .on(t.home)
      .where(sql`home = 1`),
  ],
);

// Where one kind of notice to the owner goes (policy.ts; no row: where the work started).
export const noticePrefs = sqliteTable('notice_prefs', {
  kind: text('kind').primaryKey(),
  dest: text('dest').notNull(),
  updated: real('updated').notNull(),
  by: text('by').notNull().default(''),
});

// A routing rule (policy.ts Rule): when work matches, then an action; ordered by position.
export const routingRules = sqliteTable('routing_rules', {
  id: text('id').primaryKey(),
  position: integer('position').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  match: text('match', { mode: 'json' }).$type<Json>().notNull(),
  action: text('action', { mode: 'json' }).$type<Json>().notNull(),
  note: text('note').notNull().default(''),
  updated: real('updated').notNull(),
  by: text('by').notNull().default(''),
});

// The owner's standing instructions: 'companion' (everywhere) or one app's.
export const instructions = sqliteTable('instructions', {
  scope: text('scope').primaryKey(),
  text: text('text').notNull().default(''),
  updated: real('updated').notNull(),
  by: text('by').notNull().default(''),
});

// A feature of one app's channel as the owner set it.
export const channelFeatures = sqliteTable(
  'channel_features',
  {
    app: text('app').notNull(),
    feature: text('feature').notNull(),
    value: text('value', { mode: 'json' }).$type<unknown>(),
    updated: real('updated').notNull(),
    by: text('by').notNull().default(''),
  },
  (t) => [primaryKey({ columns: [t.app, t.feature] })],
);

// --- the rows' shapes ------------------------------------------------------------------------------------------

// What the hub shows of a task: its row's columns but the record and when it was written. waiting: the owner's
// decision or answer it waits on, or 'signin' while paused for sign-in; startedBy: a name, '' for the owner; copied:
// messages copied into a case's copy thread of those in the colleague's (null outside cases); clearing: an old copy
// thread being deleted (null when none).
export type CardRow = Omit<typeof tasks.$inferSelect, 'record' | 'updatedMs'>;

// What the hub gets of a ledger item's data: these fields, and its attachments without their paths; never cards,
// drafts' markup or file paths.
export const SHOWN_ITEM_FIELDS = [
  'by',
  'to',
  'label',
  'text',
  'files',
  'private',
  'note',
  'ref',
  'action',
  'details',
  'side',
  'question',
  'where',
  'history',
] as const;

export function shownItem(data: Json): Json {
  const out: Json = {};
  for (const f of SHOWN_ITEM_FIELDS) {
    const v = data[f];
    if (v === undefined || v === '' || (Array.isArray(v) && !v.length)) continue;
    out[f] = v;
  }
  const files = data['attachments'];
  if (Array.isArray(files) && files.length)
    out['attachments'] = (files as Json[]).map((a) => ({ name: a['name'], state: a['state'], note: a['note'] }));
  return out;
}

export type LineKind = 'person' | 'owner' | 'companion' | 'app';
export type LineState = 'said' | 'edited' | 'deleted';
export type LineSide = 'thread' | 'private';

export interface LineData {
  ts: string;
  who: string;
  kind: LineKind;
  avatar: string;
  app: string;
  where: string;
  text: string;
  files: string[];
  state: LineState;
  link: string;
  side: LineSide;
  markup: 'markdown' | 'slack';
}

export interface LineRow {
  id: string;
  task: string;
  at: number;
  data: LineData;
}

export interface Voter {
  name: string;
  avatar: string;
}

export interface PollOption {
  label: string;
  votes: number;
  voters: Voter[];
}

export interface PollRow {
  id: string;
  task: string;
  open: boolean;
  closes: number;
  closed: number | null;
  question: string;
  channel: string;
  link: string;
  multiple: boolean;
  options: PollOption[];
}

export interface Label {
  name: string;
  color: string;
}

export type Ci = 'passing' | 'failing' | 'running' | '';

export interface OpenPull {
  id: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  draft: boolean;
  author: string;
  avatar: string;
  labels: Label[];
  additions: number;
  deletions: number;
  created: string;
  updated: string;
  head: string;
  ci: Ci;
}

export interface Counts {
  findings: number;
  blocking: number;
  open: number;
  open_blocking: number;
  qa: string;
}

export interface ShownFinding {
  title: string;
  severity: string;
  lane: string;
  path: string;
  line: number | null;
  start_line: number | null;
  body: string;
  link: string;
  excerpt?: string;
}

export interface ShownQa {
  verdict: string;
  text: string;
  url: string;
}

export interface Detail {
  findings: ShownFinding[];
  qa: ShownQa;
  review_url: string;
}

export interface RunPos {
  n: number;
  of: number;
  done: boolean;
}

// How a review was sized: its size, who sized it, the lead's model, how often Opus advised it and how many finding lanes
// ran (0: one pass, no children).
export interface ShownPlan {
  complexity: string;
  risk: boolean;
  guard: boolean;
  sized: string; // haiku, sonnet, or unsure when neither could
  reviewer: string;
  advised?: number;
  lanes: number;
  models: string; // "lead low · Haiku/low context · lanes Haiku/low c, Sonnet/low a d · Sonnet/low verify"
}

// A PR's latest review on the hub's list; queued/reviewing come from its review job.
export interface PullReview {
  plan?: ShownPlan;
  status?: TaskStatus | 'queued';
  outcome?: string;
  task?: string;
  head?: string;
  at?: string;
  url?: string;
  counts?: Counts;
  resumes_at?: number | null;
  signin?: boolean; // paused until the agent's model sign-in works again, not for a usage limit
  detail?: Detail;
  run?: RunPos;
  job?: string; // its review job's id: the hub reads its state (waiting, retrying, failed) from the jobs API
}

export interface PullRow extends OpenPull {
  review: PullReview | null;
}

// A decision as the companion and the hub handle it: at in epoch seconds; task: its task's id, '' when none.
export interface DecisionRow {
  id: string;
  kind: DecisionKind;
  state: DecisionState;
  at: number;
  title: string;
  body: string;
  who: string;
  task: string;
  yes: string;
  no: string;
  result: string;
  change: boolean;
}

export interface Choice {
  value: string;
  label: string;
  help?: string;
}

// One setting in settings-schema.json (the hub renders it).
export interface Field {
  key: string;
  label: string;
  help: string;
  type: 'choice' | 'bool' | 'text' | 'people' | 'links';
  default: unknown;
  options?: Choice[];
  when?: Record<string, string[]>;
  source?: 'channels' | 'github_people' | 'github_repos';
  group?: 'who' | 'reviews' | 'posts' | 'advanced';
}

export interface ChannelData {
  app: string;
  state: ChannelState;
  detail: string;
  since: number;
  link: string;
  features: Field[];
}

export interface ConfigSnapshot {
  home: string;
  paused: string[];
  notices: Record<string, string>;
  rules: Json[];
  instructions: Record<string, string>;
  features: Record<string, Record<string, unknown>>;
}

export interface Channel {
  id: string;
  name: string;
  member: boolean;
  app?: string;
}

export interface GithubUser {
  login: string;
  avatar: string;
}

export interface GithubStatus {
  ready: boolean;
  bot: string;
  accounts: string[];
  at: number;
  error: string;
}

export interface GithubBeat extends GithubStatus {
  people: GithubUser[];
  repos: string[];
}

// heartbeat.json
export interface Heartbeat {
  name?: string;
  agent?: string;
  at?: number;
  since?: number;
  connected?: boolean;
  app?: string;
  apps?: string[];
  connections?: Record<string, boolean>;
  mode?: string;
  workspace?: string;
  channels?: Channel[];
  people?: { id: string; name: string; avatar: string }[];
  github?: GithubBeat;
  agent_up?: boolean;
}

// The launcher's status.json (it keeps its own literals: it imports nothing of ours)
export interface RunnerStatus {
  name?: string;
  state?: 'installing' | 'starting' | 'not configured' | 'running' | 'failed' | 'stopped';
  since?: number;
  heartbeat?: number | null;
  version?: string;
  error?: string;
  updated?: number;
}

export type WhatsappLinkState = 'qr' | 'code' | 'failed';

// whatsapp-link.json: what the hub shows the owner to link their phone
export interface WhatsappLink {
  state: WhatsappLinkState;
  qr?: string;
  code?: string;
  expires?: number;
  error?: string;
  at?: number;
}

export const WHATSAPP_LINK = 'whatsapp-link.json';
