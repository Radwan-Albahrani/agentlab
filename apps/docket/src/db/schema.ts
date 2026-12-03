// Docket's database: the cluster's boards, their issues and everything on them. Times are epoch milliseconds.
import type {
  Actor,
  Ask,
  BoardKind,
  BoardRole,
  EstimateScale,
  Stage,
  StatusRole,
  StatusType,
  Tool,
} from '@agentlab/docket';
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export interface PipelineSettings {
  on: boolean;
  start: 'auto' | 'ask';
  plans: 'always' | 'risky' | 'never';
  merge: 'ask' | 'low_risk' | 'never';
  rounds: number;
  wip: number;
  repo: string;
}

export interface LinearSettings {
  on: boolean;
  team: string; // the team's id
  label: string; // '' : every issue of the team
  comments: boolean;
  state: 'off' | 'setup' | 'ok' | 'error';
  note: string;
  at: number; // the last pull that worked
  cursor: string; // Linear's updatedAt of the newest issue pulled
  teams: { id: string; key: string; name: string }[];
}

export type CommentAuthor = Actor | { kind: 'linear'; id: string; name: string };

export interface RunPr {
  repo: string;
  number: number;
  url: string;
}

export interface RunAsk {
  kind: Ask;
  text: string;
  at: number;
}

// ask: its agent's owner says Start first (the board says so, someone else readied it, or it has no repository);
// wip: the agent already runs as many as the board allows, so it starts when one ends
export interface PendingStart {
  state: 'ask' | 'wip';
  by: string; // the actor key that readied it
  at: number;
  why: string;
}

// The title and description as a person last wrote or OK'd them: an agent runs an issue unasked only on its owner's.
export interface Approved {
  by: string; // the person's email
  text: string; // the title, a newline, the description
}

export interface LinearSync {
  state: '' | 'ok' | 'pending' | 'error';
  note: string;
}

export const people = sqliteTable('people', {
  email: text().primaryKey(),
  handle: text().notNull().unique(),
  name: text().notNull(),
  handleSet: integer({ mode: 'boolean' }).notNull().default(false), // chosen by the person: kept over the default
});

export const boards = sqliteTable('boards', {
  id: text().primaryKey(),
  kind: text().$type<BoardKind>().notNull(),
  key: text().notNull().unique(),
  name: text().notNull(),
  description: text().notNull().default(''),
  owner: text().notNull(), // a private board's person; a team board's maker
  nextNumber: integer().notNull().default(1),
  estimates: text().$type<EstimateScale>().notNull().default('fibonacci'),
  pipeline: text({ mode: 'json' }).$type<PipelineSettings>().notNull(),
  linear: text({ mode: 'json' }).$type<LinearSettings>().notNull(),
  archived: integer({ mode: 'boolean' }).notNull().default(false),
  created: integer().notNull(),
});

export const statuses = sqliteTable(
  'statuses',
  {
    id: text().primaryKey(),
    board: text().notNull(),
    name: text().notNull(),
    type: text().$type<StatusType>().notNull(),
    color: text().notNull(),
    position: real().notNull(),
    role: text().$type<StatusRole>(),
    linear: text().notNull().default(''),
  },
  (t) => [index('statuses_board').on(t.board)],
);

export const labels = sqliteTable(
  'labels',
  { board: text().notNull(), name: text().notNull(), color: text().notNull() },
  (t) => [primaryKey({ columns: [t.board, t.name] })],
);

export const projects = sqliteTable('projects', {
  id: text().primaryKey(),
  board: text().notNull(),
  name: text().notNull(),
  repo: text().notNull().default(''),
});

export const views = sqliteTable('views', {
  id: text().primaryKey(),
  board: text().notNull(),
  person: text().notNull(), // who made it
  shared: integer({ mode: 'boolean' }).notNull().default(false),
  name: text().notNull(),
  filters: text({ mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  group: text().notNull().default(''),
  sort: text().notNull().default(''),
  layout: text().$type<'board' | 'list'>().notNull().default('board'),
});

export const members = sqliteTable(
  'members',
  { board: text().notNull(), email: text().notNull(), role: text().$type<BoardRole>().notNull() },
  (t) => [primaryKey({ columns: [t.board, t.email] }), index('members_email').on(t.email)],
);

// someone @mentioned a person not on a team board: a board owner lets them in, or not
export const invites = sqliteTable(
  'invites',
  { board: text().notNull(), email: text().notNull(), by: text().notNull(), at: integer().notNull() },
  (t) => [primaryKey({ columns: [t.board, t.email] })],
);

// a person gives their own agent a board they belong to; what it gets is capped by their role there
export const grants = sqliteTable(
  'grants',
  {
    board: text().notNull(),
    agent: text().notNull(),
    level: text().$type<'read' | 'work'>().notNull(),
    by: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.board, t.agent] })],
);

export const issues = sqliteTable(
  'issues',
  {
    id: text().primaryKey(),
    board: text().notNull(),
    number: integer().notNull(),
    title: text().notNull(),
    body: text().notNull().default(''),
    status: text().notNull(),
    position: real().notNull(),
    priority: integer().notNull().default(0),
    labels: text({ mode: 'json' }).$type<string[]>().notNull(),
    project: text().notNull().default(''),
    estimate: integer(),
    due: text().notNull().default(''),
    parent: text().notNull().default(''),
    assignee: text({ mode: 'json' }).$type<Actor>(),
    creator: text({ mode: 'json' }).$type<Actor>().notNull(),
    run: text().notNull().default(''), // its current pipeline run
    start: text({ mode: 'json' }).$type<PendingStart>(), // a run not started yet: why it waits
    approved: text({ mode: 'json' }).$type<Approved>(),
    archived: integer({ mode: 'boolean' }).notNull().default(false),
    created: integer().notNull(),
    updated: integer().notNull(),
    entered: integer().notNull(),
    linearId: text().notNull().default(''),
    linearKey: text().notNull().default(''),
    linearUrl: text().notNull().default(''),
    linearSeen: text().notNull().default(''), // Linear's updatedAt when last pulled or pushed
    linearWanted: integer({ mode: 'boolean' }).notNull().default(false), // made with "also in Linear"
    linearSync: text({ mode: 'json' }).$type<LinearSync>().notNull(),
  },
  (t) => [
    uniqueIndex('issues_number').on(t.board, t.number),
    index('issues_board').on(t.board, t.status),
    index('issues_linear').on(t.linearId),
  ],
);

export const relations = sqliteTable(
  'relations',
  {
    id: text().primaryKey(),
    issue: text().notNull(), // the one that blocks, or is the duplicate
    type: text().$type<'blocks' | 'related' | 'duplicate'>().notNull(),
    to: text().notNull(),
  },
  (t) => [index('relations_issue').on(t.issue), index('relations_to').on(t.to)],
);

export const subscribers = sqliteTable(
  'subscribers',
  { issue: text().notNull(), email: text().notNull(), on: integer({ mode: 'boolean' }).notNull() },
  (t) => [primaryKey({ columns: [t.issue, t.email] })],
);

export const comments = sqliteTable(
  'comments',
  {
    id: text().primaryKey(),
    issue: text().notNull(),
    parent: text().notNull().default(''), // the thread's first comment ('' : it starts one); one level
    body: text().notNull(),
    author: text({ mode: 'json' }).$type<CommentAuthor>().notNull(),
    created: integer().notNull(),
    edited: integer().notNull().default(0),
    deleted: integer({ mode: 'boolean' }).notNull().default(false),
    mentions: text({ mode: 'json' }).$type<string[]>().notNull(),
    linearId: text().notNull().default(''),
    linearPending: text().$type<'' | 'update' | 'delete'>().notNull().default(''), // a change Linear lacks yet
    shared: integer({ mode: 'boolean' }).notNull().default(false), // an agent's words its owner sent to Linear
  },
  (t) => [index('comments_issue').on(t.issue, t.created), index('comments_linear').on(t.linearId)],
);

export const reactions = sqliteTable(
  'reactions',
  { comment: text().notNull(), emoji: text().notNull(), who: text().notNull(), name: text().notNull() },
  (t) => [primaryKey({ columns: [t.comment, t.emoji, t.who] })],
);

export const history = sqliteTable(
  'history',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    issue: text().notNull(),
    at: integer().notNull(),
    kind: text().notNull(),
    by: text().notNull(),
    from: text().notNull().default(''),
    to: text().notNull().default(''),
    detail: text().notNull().default(''),
  },
  (t) => [index('history_issue').on(t.issue, t.at)],
);

// a person's Docket inbox
export const notices = sqliteTable(
  'notices',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    person: text().notNull(),
    board: text().notNull(),
    issue: text().notNull().default(''), // '' : about the board (an invitation)
    kind: text().$type<'mention' | 'reply' | 'assigned' | 'ask' | 'invite'>().notNull(),
    comment: text().notNull().default(''),
    by: text().notNull(),
    at: integer().notNull(),
    read: integer({ mode: 'boolean' }).notNull().default(false),
  },
  (t) => [index('notices_person').on(t.person, t.read)],
);

// a companion asked by @mention, running on the writer's own agent
export const mentionRuns = sqliteTable(
  'mention_runs',
  {
    id: text().primaryKey(),
    issue: text().notNull(),
    comment: text().notNull(),
    root: text().notNull(),
    agent: text().notNull(),
    companion: text().notNull(), // '' : the agent itself
    by: text().notNull(), // the person who asked
    state: text().$type<'queued' | 'started' | 'answered' | 'failed'>().notNull(),
    thread: text().notNull().default(''),
    reason: text().notNull().default(''),
    reply: text().notNull().default(''),
    asked: integer().notNull(),
    ended: integer().notNull().default(0),
  },
  (t) => [index('mention_runs_issue').on(t.issue)],
);

// a pipeline run of an issue on its assignee agent; the agent reports each stage
export const runs = sqliteTable(
  'runs',
  {
    id: text().primaryKey(),
    issue: text().notNull(),
    agent: text().notNull(),
    companion: text().notNull().default(''),
    attempt: integer().notNull(),
    stage: text().$type<Stage>().notNull(),
    detail: text().notNull().default(''),
    pr: text({ mode: 'json' }).$type<RunPr>(),
    ask: text({ mode: 'json' }).$type<RunAsk>(),
    mergeAt: integer().notNull().default(0), // a merge's yes: when its Undo ends (0 : none pending)
    by: text().notNull(), // who started it
    started: integer().notNull(),
    updated: integer().notNull(),
  },
  (t) => [index('runs_issue').on(t.issue), index('runs_agent').on(t.agent, t.stage)],
);

// each agent's own chats' tools and its companions, as the agent last sent them
export const agents = sqliteTable('agents', {
  id: text().primaryKey(),
  own: text({ mode: 'json' }).$type<Tool[]>().notNull(),
  linked: integer().notNull().default(0), // when it last sent them
});

export const companions = sqliteTable(
  'companions',
  {
    agent: text().notNull(),
    handle: text().notNull(),
    name: text().notNull(),
    tools: text({ mode: 'json' }).$type<Tool[]>().notNull(),
    bot: text().notNull().default(''),
  },
  (t) => [primaryKey({ columns: [t.agent, t.handle] })],
);
