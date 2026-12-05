// runs.db: what the Accounts app keeps between restarts besides its queue's jobs. Small; the agent user's alone.
import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { HANDOVER_STATES } from '../docket/handover-machine.ts';
import { MENTION_STATES, type MentionContext } from '../docket/mention-machine.ts';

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

// The companion (its bot's container name) whose bridge start opened a chat: only it sends to, stops or ends it.
export const bridgedThreads = sqliteTable('bridged_threads', {
  thread: text('thread').primaryKey(),
  companion: text('companion').notNull(),
  at: real('at').notNull(),
});
