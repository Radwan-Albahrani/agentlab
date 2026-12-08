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

export const COMPANION_MIGRATIONS: MigrationsJournal = [
  { name: '0000_baseline', timestamp: Date.UTC(2026, 11, 3), sql: BASELINE },
  { name: '0001_v2', timestamp: Date.UTC(2026, 11, 8), sql: V2 },
];

// config.db as the hub makes it (the hub runs these; the companion only reads).
export const CONFIG_SQL = `
CREATE TABLE IF NOT EXISTS channel_settings (app TEXT PRIMARY KEY, home BOOLEAN NOT NULL DEFAULT 0,
  paused BOOLEAN NOT NULL DEFAULT 0, updated FLOAT NOT NULL, by TEXT NOT NULL DEFAULT '');
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS channel_settings_home ON channel_settings (home) WHERE home = 1;
--> statement-breakpoint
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

export const CONFIG_MIGRATIONS: MigrationsJournal = [
  { name: '0000_baseline', timestamp: Date.UTC(2026, 11, 3), sql: CONFIG_SQL },
];
