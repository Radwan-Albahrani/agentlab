// companion.db's schema as SQL migrations, run in order by Drizzle's migrator at start. 0000 is the baseline: the
// tables the Python companion made, so an existing database is taken as it is and a new one gets the same.
import type { MigrationsJournal } from 'drizzle-orm/migrator';

const BASELINE = `
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at FLOAT NOT NULL, kind TEXT, title TEXT, task TEXT, "to" TEXT,
  detail TEXT, ok BOOLEAN DEFAULT '1' NOT NULL);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS events_at ON events (at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS events_kind ON events (kind, at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT '',
  requester TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', waiting TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT '', started TEXT NOT NULL DEFAULT '', ended TEXT NOT NULL DEFAULT '',
  thread TEXT NOT NULL DEFAULT '', slack TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '', updated FLOAT,
  resumes_at TEXT NOT NULL DEFAULT '', started_by TEXT NOT NULL DEFAULT '', via TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '', party TEXT NOT NULL DEFAULT '', phase TEXT NOT NULL DEFAULT '',
  case_link TEXT NOT NULL DEFAULT '', project TEXT NOT NULL DEFAULT '', route_by TEXT NOT NULL DEFAULT '',
  route_why TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', copied TEXT NOT NULL DEFAULT '',
  clearing TEXT NOT NULL DEFAULT '');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tasks_started ON tasks (started);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS thread (id TEXT PRIMARY KEY, task TEXT NOT NULL, at FLOAT NOT NULL, data JSON NOT NULL,
  updated FLOAT);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS thread_task ON thread (task, at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, task TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
  state TEXT NOT NULL, at FLOAT NOT NULL, data JSON NOT NULL, updated FLOAT);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS items_task ON items (task, seq);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, at FLOAT NOT NULL,
  data JSON NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS channels (app TEXT PRIMARY KEY, state TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
  since FLOAT NOT NULL, link TEXT NOT NULL DEFAULT '', updated FLOAT, features JSON);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS polls (id TEXT PRIMARY KEY, task TEXT NOT NULL, open BOOLEAN NOT NULL, closes FLOAT,
  data JSON NOT NULL, updated FLOAT);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS pulls (id TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, updated TEXT NOT NULL,
  data JSON NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS store (key VARCHAR PRIMARY KEY, value JSON NOT NULL, updated FLOAT);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, at FLOAT NOT NULL);
`;

// v2: one tasks table (the hub's card columns and the companion's record of the task, which the store's task:* rows
// held), its ledger, review and decisions in tables of their own with foreign keys, the settings, times in ms. The old
// tables are renamed *_v1: the fold (fold.ts) moves their rows over and drops them once it read the new ones back.
const V2 = `
ALTER TABLE tasks RENAME TO tasks_v1;
--> statement-breakpoint
DROP INDEX IF EXISTS tasks_started;
--> statement-breakpoint
ALTER TABLE decisions RENAME TO decisions_v1;
--> statement-breakpoint
ALTER TABLE items RENAME TO items_v1;
--> statement-breakpoint
DROP INDEX IF EXISTS items_task;
--> statement-breakpoint
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('task', 'errand', 'review')),
  title TEXT NOT NULL DEFAULT '',
  requester TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'working'
    CHECK (status IN ('working', 'waiting', 'paused', 'done', 'failed', 'stopped')),
  waiting TEXT NOT NULL DEFAULT '',
  outcome TEXT NOT NULL DEFAULT '',
  party TEXT NOT NULL DEFAULT 'owner' CHECK (party IN ('owner', 'colleague', 'errand')),
  phase TEXT NOT NULL DEFAULT '' CHECK (phase IN ('', 'working', 'waiting_owner', 'waiting_answer', 'paused',
    'answered', 'nothing_to_do', 'stopped', 'failed')),
  thread_id TEXT NOT NULL DEFAULT '',
  chat_link TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  case_link TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '',
  route_by TEXT NOT NULL DEFAULT '' CHECK (route_by IN ('', 'repo', 'named', 'channel', 'thread', 'topic', 'default',
    'checkout', 'earlier')),
  route_why TEXT NOT NULL DEFAULT '',
  started_by TEXT NOT NULL DEFAULT '',
  via TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  copied_n INTEGER,
  copied_total INTEGER,
  clearing_n INTEGER,
  clearing_total INTEGER,
  resumes_at_ms INTEGER,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  ended_ms INTEGER,
  record JSON
);
--> statement-breakpoint
CREATE INDEX tasks_created ON tasks (created_ms, id);
--> statement-breakpoint
CREATE INDEX tasks_party_phase ON tasks (party, phase, created_ms);
--> statement-breakpoint
CREATE INDEX tasks_kind_status ON tasks (kind, status);
--> statement-breakpoint
CREATE INDEX tasks_thread ON tasks (thread_id);
--> statement-breakpoint
CREATE TABLE ledger_items (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('in', 'final', 'message', 'edit', 'approval', 'credential', 'poll_change',
    'review')),
  state TEXT NOT NULL CHECK (state IN ('received', 'awaiting_owner', 'approved', 'sent', 'silent', 'applied',
    'refused', 'rejected', 'replaced', 'withdrawn', 'failed', 'dry_run', 'lost')),
  at_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  data JSON NOT NULL
);
--> statement-breakpoint
CREATE INDEX ledger_items_task ON ledger_items (task_id, seq);
--> statement-breakpoint
CREATE INDEX ledger_items_state ON ledger_items (state, task_id);
--> statement-breakpoint
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('approval', 'reply', 'post', 'edit', 'login', 'request', 'draft')),
  state TEXT NOT NULL CHECK (state IN ('waiting', 'deciding', 'approved', 'declined', 'stale', 'failed')),
  at_ms INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  who TEXT NOT NULL DEFAULT '',
  yes TEXT NOT NULL DEFAULT '',
  no TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  change INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE INDEX decisions_state ON decisions (state, at_ms);
--> statement-breakpoint
CREATE TABLE reviews (
  task_id TEXT PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  review_id TEXT,
  repo TEXT,
  number INTEGER,
  url TEXT,
  head TEXT,
  installation INTEGER,
  rereview TEXT,
  author TEXT,
  title TEXT,
  asked_by JSON,
  published TEXT,
  summary TEXT,
  plan JSON,
  counts JSON,
  detail JSON
);
--> statement-breakpoint
CREATE TABLE settings (key TEXT PRIMARY KEY, value JSON NOT NULL, version INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL, by TEXT NOT NULL DEFAULT '');
`;

// v3: the JSON of tasks (their record), ledger_items (data) and thread (data) as columns of their own, and tasks.followed
// for a task the companion keeps a record of. columns.ts moves the rows over and drops the JSON columns once it read them
// back (COLUMNS_STEP).
const V3 = `
ALTER TABLE tasks ADD COLUMN followed INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_thread" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_title" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "route" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "channel" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "thread_ts" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "outbox" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "trigger_ts" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "line" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "start" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "burst_start" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "seen" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "step_from" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "asked" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "prs" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "workers_said" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "last_status" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "last_status_at" REAL;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "quiet_since" REAL;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "options" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_key" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "moved" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "audit" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_party" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "case" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "turn" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_phase" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "phases" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "items_rev" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "question" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "paused" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "retry" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "preview" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "seen_ts" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "latest" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "ended" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "closed" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "poll" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "queue" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "down_since" REAL;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_source" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "source_ch" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "source_im" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "source_thread" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "mirror" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "owner_dm" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "own_summary" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "headline" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "model" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "escalated" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "stop_cause" TEXT;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "pause_closed" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "by" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "to" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "label" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "text" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "files" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "private" INTEGER;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "first" INTEGER;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "ts" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "card" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "ref" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "side" INTEGER;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "attachments" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "after" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "action" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "md" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "post" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "where" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "msgs" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "reply" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "details" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "question" INTEGER;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "poll" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "raw_to" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "change" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "note" TEXT;
--> statement-breakpoint
ALTER TABLE ledger_items ADD COLUMN "history" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "ts" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "who" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "kind" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "avatar" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "app" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "where" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "text" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "files" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "state" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "link" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "side" TEXT;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "markup" TEXT;

`;

// v4: the data of polls and pulls as columns of their own; columns.ts moves the rows over and drops `data` once it read
// them back (POLLS_PULLS_STEP).
const V4 = `
ALTER TABLE polls ADD COLUMN "closed" REAL;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "question" TEXT;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "channel" TEXT;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "link" TEXT;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "multiple" INTEGER;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "options" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "title" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "url" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "draft" INTEGER;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "author" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "avatar" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "labels" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "additions" INTEGER;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "deletions" INTEGER;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "created" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "head" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "ci" TEXT;
--> statement-breakpoint
ALTER TABLE pulls ADD COLUMN "review" TEXT;
`;

// v5: every REAL seconds column becomes an integer ms one named for it; the old column goes once its values are in the new
// one (an index on it is made again on the new one). The *_ms columns the late-columns pass (store.ts) leaves to this.
const V5 = `
DROP INDEX IF EXISTS events_at;
--> statement-breakpoint
DROP INDEX IF EXISTS events_kind;
--> statement-breakpoint
ALTER TABLE events ADD COLUMN "at_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE events SET "at_ms" = CAST(ROUND("at" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE events DROP COLUMN "at";
--> statement-breakpoint
CREATE INDEX events_at ON events (at_ms);
--> statement-breakpoint
CREATE INDEX events_kind ON events (kind, at_ms);
--> statement-breakpoint
ALTER TABLE channels ADD COLUMN "since_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE channels ADD COLUMN "updated_ms" INTEGER;
--> statement-breakpoint
UPDATE channels SET "since_ms" = CAST(ROUND("since" * 1000) AS INTEGER), "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE channels DROP COLUMN "since";
--> statement-breakpoint
ALTER TABLE channels DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE store ADD COLUMN "updated_ms" INTEGER;
--> statement-breakpoint
UPDATE store SET "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE store DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE meta ADD COLUMN "at_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE meta SET "at_ms" = CAST(ROUND("at" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE meta DROP COLUMN "at";
--> statement-breakpoint
DROP INDEX IF EXISTS thread_task;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "at_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE thread ADD COLUMN "updated_ms" INTEGER;
--> statement-breakpoint
UPDATE thread SET "at_ms" = CAST(ROUND("at" * 1000) AS INTEGER), "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE thread DROP COLUMN "at";
--> statement-breakpoint
ALTER TABLE thread DROP COLUMN "updated";
--> statement-breakpoint
CREATE INDEX thread_task ON thread (task, at_ms);
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "closes_ms" INTEGER;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "updated_ms" INTEGER;
--> statement-breakpoint
ALTER TABLE polls ADD COLUMN "closed_ms" INTEGER;
--> statement-breakpoint
UPDATE polls SET "closes_ms" = CAST(ROUND("closes" * 1000) AS INTEGER), "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER), "closed_ms" = CAST(ROUND("closed" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE polls DROP COLUMN "closes";
--> statement-breakpoint
ALTER TABLE polls DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE polls DROP COLUMN "closed";
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "last_status_ms" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "quiet_since_ms" INTEGER;
--> statement-breakpoint
ALTER TABLE tasks ADD COLUMN "down_since_ms" INTEGER;
--> statement-breakpoint
UPDATE tasks SET "last_status_ms" = CAST(ROUND("last_status_at" * 1000) AS INTEGER), "quiet_since_ms" = CAST(ROUND("quiet_since" * 1000) AS INTEGER), "down_since_ms" = CAST(ROUND("down_since" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN "last_status_at";
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN "quiet_since";
--> statement-breakpoint
ALTER TABLE tasks DROP COLUMN "down_since";
`;

export const COMPANION_MIGRATIONS: MigrationsJournal = [
  { name: '0000_baseline', timestamp: Date.UTC(2026, 11, 3), sql: BASELINE },
  { name: '0001_v2', timestamp: Date.UTC(2026, 11, 8), sql: V2 },
  { name: '0002_columns', timestamp: Date.UTC(2026, 11, 9), sql: V3 },
  { name: '0003_polls_pulls', timestamp: Date.UTC(2026, 11, 10), sql: V4 },
  { name: '0004_time_ms', timestamp: Date.UTC(2026, 11, 11), sql: V5 },
];

// config.db as the hub makes it (the hub runs these; the companion only reads). Home and paused are the channels
// service's, on each attachment; an older config.db's channel_settings table is folded into it by the hub, then dropped.
export const CONFIG_SQL = `
CREATE TABLE IF NOT EXISTS notice_prefs (kind TEXT PRIMARY KEY, dest TEXT NOT NULL, updated FLOAT NOT NULL,
  by TEXT NOT NULL DEFAULT '');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS routing_rules (id TEXT PRIMARY KEY, position INTEGER NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT 1, "match" JSON NOT NULL, action JSON NOT NULL, note TEXT NOT NULL DEFAULT '',
  updated FLOAT NOT NULL, by TEXT NOT NULL DEFAULT '');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS instructions (scope TEXT PRIMARY KEY, text TEXT NOT NULL DEFAULT '', updated FLOAT NOT NULL,
  by TEXT NOT NULL DEFAULT '');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS channel_features (app TEXT NOT NULL, feature TEXT NOT NULL, value JSON,
  updated FLOAT NOT NULL, by TEXT NOT NULL DEFAULT '', PRIMARY KEY (app, feature));
`;

// config.db's times as integer ms in columns named for it, as companion.db's (V5).
const CONFIG_V1 = `
ALTER TABLE notice_prefs ADD COLUMN "updated_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE notice_prefs SET "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE notice_prefs DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE routing_rules ADD COLUMN "updated_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE routing_rules SET "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE routing_rules DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE instructions ADD COLUMN "updated_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE instructions SET "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE instructions DROP COLUMN "updated";
--> statement-breakpoint
ALTER TABLE channel_features ADD COLUMN "updated_ms" INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE channel_features SET "updated_ms" = CAST(ROUND("updated" * 1000) AS INTEGER);
--> statement-breakpoint
ALTER TABLE channel_features DROP COLUMN "updated";
`;

export const CONFIG_MIGRATIONS: MigrationsJournal = [
  { name: '0000_baseline', timestamp: Date.UTC(2026, 11, 3), sql: CONFIG_SQL },
  { name: '0001_time_ms', timestamp: Date.UTC(2026, 11, 11), sql: CONFIG_V1 },
];
