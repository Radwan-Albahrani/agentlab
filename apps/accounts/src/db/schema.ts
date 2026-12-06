// runs.db: what the Accounts app keeps between restarts besides its queue's jobs. Small; the agent user's alone.
import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { HANDOVER_STATES } from '../docket/handover-machine.ts';
import { MENTION_STATES, type MentionContext } from '../docket/mention-machine.ts';
import {
  CLAIM_STATES,
  FIX_STATES,
  MONITOR_STATES,
  NOTICE_KINDS,
  SIGNIN_STATES,
  WATCH_STATES,
  type Called,
  type NoticeButton,
  type WatchLog,
  type WatchView,
} from '@agentlab/contracts/watch';
import type { ClaimContext } from '../watch/claim-machine.ts';
import type { FixContext } from '../watch/fix-machine.ts';
import type { MonitorContext } from '../watch/monitor-machine.ts';
import type { Baseline } from '../watch/rules.ts';
import type { SigninContext } from '../watch/signin-machine.ts';
import type { Ask, Claim, Monitor, RepoConfig } from '../watch/spec.ts';
import type { WatchContext } from '../watch/watch-machine.ts';

// Which companion a T3 chat speaks for (its id in companions.json): its Docket tools and role. A chat with no row is
// one of the agent's own.
export const grants = sqliteTable('grants', {
  thread: text('thread').primaryKey(),
  companion: text('companion').notNull(),
  at: real('at').notNull(),
});

// The chat a companion's bridge start opened for its request id, so a start retried after a timeout gets it again.
export const starts = sqliteTable('starts', {
  requestId: text('request_id').primaryKey(),
  thread: text('thread').notNull(),
  at: real('at').notNull(),
});

// A Docket pipeline run in this agent: the service's dispatch and the machine's persisted snapshot.
export const runs = sqliteTable('runs', {
  runId: text('run_id').primaryKey(),
  dispatch: text('dispatch', { mode: 'json' }).$type<unknown>().notNull(), // toAgent.startRun's input
  saved: text('saved', { mode: 'json' }).$type<unknown>().notNull(), // the machine's stage and context
  facts: text('facts', { mode: 'json' }).$type<unknown>().notNull(), // its chats, plan, pull request, notes
  stage: text('stage').notNull(),
  updated: real('updated').notNull(),
});

// A companion's @mention run: its chat, so a reply in the same thread to the same companion goes on there.
export const mentions = sqliteTable('mentions', {
  mentionId: text('mention_id').primaryKey(),
  issue: text('issue').notNull(), // its identifier
  root: text('root').notNull(), // the thread's first comment
  companion: text('companion').notNull(), // the handle asked; '' for the agent itself
  thread: text('thread').notNull().default(''),
  state: text('state', { enum: MENTION_STATES }).notNull(), // its machine's (mention-machine.ts)
  context: text('context', { mode: 'json' }).$type<MentionContext>(), // ...and its context; null on a row from before
  at: real('at').notNull(),
});

// A pull request handed to the owner's companion to review as its GitHub App (bridge handovers/handBack).
export const handovers = sqliteTable('handovers', {
  id: text('id').primaryKey(), // run, attempt, kind and round: handing the same one back twice is a no-op
  runId: text('run_id').notNull(),
  kind: text('kind', { enum: ['review'] }).notNull(), // review only: merges are the owner's, never a GitHub App's
  repo: text('repo').notNull(),
  number: integer('number').notNull(),
  state: text('state', { enum: HANDOVER_STATES }).notNull(), // its machine's (handover-machine.ts)
  verdict: text('verdict').notNull().default(''),
  summary: text('summary').notNull().default(''),
  url: text('url').notNull().default(''),
  problem: text('problem').notNull().default(''),
  created: real('created').notNull(),
  taken: real('taken'),
  taker: text('taker'), // the companion that took it: only it answers it
  answered: real('answered'),
});

// A PR watch: the PR and its way to production so far, where it was asked from (its notices go there; null: nowhere,
// the hub and its T3 chat show it), its machine's state and context (watch/watch-machine.ts), its T3 chat, the release
// signal it runs with, and who did what.
export const watches = sqliteTable('watches', {
  id: text('id').primaryKey(),
  repo: text('repo').notNull(),
  number: integer('number').notNull(),
  title: text('title').notNull().default(''),
  url: text('url').notNull().default(''),
  pr: text('pr', { mode: 'json' })
    .$type<WatchView['pr']>()
    .notNull()
    .default({ openedAt: 0, mergedAt: 0, review: '', checks: '' }),
  called: text('called', { mode: 'json' }).$type<Called | null>(), // null: started in T3 or on the hub
  by: text('by').notNull(), // who started it, in words
  state: text('state', { enum: WATCH_STATES }).notNull(),
  context: text('context', { mode: 'json' }).$type<WatchContext>().notNull(),
  thread: text('thread').notNull().default(''),
  config: text('config', { mode: 'json' }).$type<RepoConfig | null>(),
  asks: text('asks', { mode: 'json' }).$type<Ask[]>().notNull().default([]), // calls not read-only its plan asks for
  answer: text('answer').notNull().default(''), // the owner's words on how they check production
  noSignal: text('no_signal', { mode: 'json' }).$type<string[]>().notNull().default([]),
  log: text('log', { mode: 'json' }).$type<WatchLog[]>().notNull().default([]),
  summary: text('summary').notNull().default(''),
  created: real('created').notNull(),
  updated: real('updated').notNull(),
});

// One monitor of a watch: what the exploration wrote, its machine (watch/monitor-machine.ts) and its baseline.
export const watchMonitors = sqliteTable('watch_monitors', {
  id: text('id').primaryKey(), // <watch>/<monitor>
  watchId: text('watch_id').notNull(),
  spec: text('spec', { mode: 'json' }).$type<Monitor>().notNull(),
  state: text('state', { enum: MONITOR_STATES }).notNull(),
  context: text('context', { mode: 'json' }).$type<MonitorContext>().notNull(),
  baseline: text('baseline', { mode: 'json' }).$type<Baseline | null>(),
  lastTick: real('last_tick').notNull().default(0), // the end of the window the last tick read
});

// One claim of a watch's PR: what the exploration wrote down and its machine (watch/claim-machine.ts).
export const watchClaims = sqliteTable('watch_claims', {
  id: text('id').primaryKey(), // <watch>/<claim>
  watchId: text('watch_id').notNull(),
  spec: text('spec', { mode: 'json' }).$type<Claim>().notNull(),
  state: text('state', { enum: CLAIM_STATES }).notNull(),
  context: text('context', { mode: 'json' }).$type<ClaimContext>().notNull(),
});

// What one tick read of one monitor, so the hub draws its line without asking the tool again.
export const watchPoints = sqliteTable('watch_points', {
  id: text('id').primaryKey(), // <watch>/<monitor>/<to>
  watchId: text('watch_id').notNull(),
  monitorId: text('monitor_id').notNull(),
  from: real('from').notNull(),
  to: real('to').notNull(),
  value: real('value').notNull(), // all groups together
  usual: real('usual').notNull(),
  samples: real('samples').notNull().default(0), // the events behind it
  verdict: text('verdict', { enum: ['quiet', 'fired', 'missed'] }).notNull(),
  why: text('why').notNull().default(''), // a missed tick's reason
});

// A signature that fired (a monitor and group): it wakes the model once, later ticks add to its count; its fix machine
// (watch/fix-machine.ts) once a wake took it.
export const watchHits = sqliteTable('watch_hits', {
  id: text('id').primaryKey(), // <watch>/<monitor>/<group hash>
  watchId: text('watch_id').notNull(),
  monitorId: text('monitor_id').notNull(),
  claim: text('claim').notNull().default(''), // the claim whose failure it is; '' for something new that broke
  isNew: integer('is_new', { mode: 'boolean' }).notNull().default(false), // never seen before release
  group: text('group').notNull(),
  title: text('title').notNull(), // the group as read (the hub's), never sent to chat apps
  value: real('value').notNull(), // the latest window's
  usual: real('usual').notNull(),
  minutes: real('minutes').notNull(),
  total: real('total').notNull(), // every window's since it first fired
  severe: integer('severe', { mode: 'boolean' }).notNull().default(false),
  link: text('link').notNull().default(''),
  evidence: text('evidence', { mode: 'json' }).$type<Record<string, unknown>[]>().notNull().default([]),
  first: real('first').notNull(),
  last: real('last').notNull(),
  woken: integer('woken', { mode: 'boolean' }).notNull().default(false),
  fixState: text('fix_state', { enum: FIX_STATES }),
  fixContext: text('fix_context', { mode: 'json' }).$type<FixContext>(),
});

// A connector's sign-in as the watches see it (watch/signin-machine.ts).
export const watchSignins = sqliteTable('watch_signins', {
  server: text('server').primaryKey(),
  state: text('state', { enum: SIGNIN_STATES }).notNull(),
  context: text('context', { mode: 'json' }).$type<SigninContext>().notNull(),
  updated: real('updated').notNull(),
});

// What the owner approved on a watch's confirm, kept for the next watches: each repository's release signal and notes,
// and each tool ("server/tool") monitors may call. Only the owner's confirm writes these (watch/store.ts remember).
export const watchRepos = sqliteTable('watch_repos', {
  repo: text('repo').primaryKey(),
  config: text('config', { mode: 'json' }).$type<RepoConfig>().notNull(),
  by: text('by').notNull(),
  at: real('at').notNull(),
});
// The calls the owner approved: one tool with one argument template in one repository (spec.ts askKey). Each keeps the
// owner's signed Allow and every call it was shown with, so a row written any other way approves nothing.
export const watchTools = sqliteTable('watch_tools', {
  key: text('key').primaryKey(),
  repo: text('repo').notNull(),
  server: text('server').notNull(),
  tool: text('tool').notNull(),
  args: text('args', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  approval: text('approval').notNull(),
  calls: text('calls', { mode: 'json' }).$type<Ask[]>().notNull(),
  by: text('by').notNull(),
  at: real('at').notNull(),
});

// Each signed approval used once (approval.ts): one seen again is refused.
export const watchApprovals = sqliteTable('watch_approvals', {
  id: text('id').primaryKey(),
  at: real('at').notNull(),
});

// A message for the owner, carried by the companion that was called (or the owner's routing when none): text only,
// never raw log lines or event payloads; buttons the owner presses come back as the watch's actions.
export const watchNotices = sqliteTable('watch_notices', {
  id: text('id').primaryKey(),
  watchId: text('watch_id').notNull(),
  kind: text('kind', { enum: NOTICE_KINDS }).notNull(),
  text: text('text').notNull(),
  called: text('called', { mode: 'json' }).$type<Called | null>(),
  buttons: text('buttons', { mode: 'json' }).$type<NoticeButton[]>().notNull().default([]),
  created: real('created').notNull(),
  taken: real('taken'), // the companion posted it
});

// The companion (its bot's container name) whose bridge start opened a chat: only it sends to, stops or ends it.
export const bridgedThreads = sqliteTable('bridged_threads', {
  thread: text('thread').primaryKey(),
  companion: text('companion').notNull(),
  at: real('at').notNull(),
});
