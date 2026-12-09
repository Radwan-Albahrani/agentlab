// The companion <-> hub contract: every table of companion.db (the companion writes, the hub reads) and config.db (the
// hub writes, the companion reads), with the shapes of their JSON columns. Folder <data>/companions/<name>/.
import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { ChannelState, DecisionKind, DecisionState } from '@agentlab/core/companion-model';

export type TaskStatus = 'working' | 'waiting' | 'paused' | 'done' | 'failed' | 'stopped';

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
  sized: string; // the tier that sized it (quick, standard, deep), fixed when the owner fixed one, or none when none could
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
