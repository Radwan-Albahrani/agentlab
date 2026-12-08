// Docket's database: the cluster's boards, their issues and everything on them. Times are epoch milliseconds.
import type {
  Actor,
  Ask,
  BoardKind,
  BoardRole,
  EstimateScale,
  Halt,
  Priority,
  Resumable,
  RunWait,
  Stage,
  StatusRole,
  StatusType,
  Tool,
} from '@agentlab/core/docket-model';
import type { WorkspaceRepo } from '@agentlab/core/docket-repo';
import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export interface PipelineSettings {
  on: boolean;
  start: 'auto' | 'ask';
  plans: 'always' | 'risky' | 'never';
  merge: 'ask' | 'low_risk' | 'never';
  rounds: number;
  wip: number;
  repo: string;
  agent?: string; // the board's default agent ('' : none)
  autoPickup?: boolean; // Ready issues nobody else has go to the default agent by themselves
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
  by?: string; // the person whose key it is: Linear's "me" is them here
  me?: LinearPerson | null; // the key's own Linear user
  repaired?: number; // the re-sync of every linked issue that last ran to the end (REPAIR_VERSION)
  repair?: LinearRepair;
}

// A re-sync of every issue linked to Linear, as its job goes.
export interface LinearRepair {
  state: '' | 'running' | 'done' | 'error';
  done: number;
  total: number;
  changed: number; // issues it corrected
  at: number;
  note: string;
}

// Someone in Linear who is not on the board: kept on the issue as Linear has them, read-only.
export interface LinearPerson {
  id: string;
  name: string;
  email: string;
  avatar: string;
}

// An issue of Linear's that is not on the board, as a relation or a parent shows it.
export interface LinearRef {
  id: string;
  identifier: string;
  title: string;
  url: string;
  state: string; // the state's name
  type: string; // the state's type
}

export interface Cycle {
  id: string;
  number: number;
  name: string;
  starts: string;
  ends: string;
}

export interface LinkPr {
  repo: string;
  number: number;
  state: string; // open, draft, merged, closed ('' : not known)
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

// a stopped or failed run's chats as its agent last reported them (at: that report's time, epoch ms)
export interface RunHalt {
  state: Halt;
  why: string;
  at: number;
}

// ask: its agent's owner says Start first (the board says so, or someone else readied it);
// wip: the agent already runs as many as the board allows, so it starts when one ends;
// blocked: an open issue blocks it, so it starts when the last of them closes
export interface PendingStart {
  state: 'ask' | 'wip' | 'blocked';
  by: string; // the actor key that readied it
  at: number;
  why: string; // as it read when asked; an ask with `about` is told from it afresh, with names as they are now
  // why it asks: someone else readied it (`who` did), someone else wrote its text (`who`, '' when unknown), or the board
  about?: { reason: 'readied' | 'text' | 'board'; who: string };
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
  linear: text().notNull().default(''), // the Linear project it follows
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
    priority: integer().$type<Priority>().notNull().default(0),
    labels: text({ mode: 'json' }).$type<string[]>().notNull(),
    project: text().notNull().default(''),
    estimate: integer(),
    due: text().notNull().default(''),
    parent: text().notNull().default(''),
    assignee: text({ mode: 'json' }).$type<Actor>(),
    creator: text({ mode: 'json' }).$type<Actor>().notNull(),
    run: text().notNull().default(''), // its current pipeline run
    part: text().notNull().default(''), // the later part of a run's plan it holds ("<run>-part-<n>", '' : none)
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
    linearSync: text({ mode: 'json' }).$type<LinearSync>().notNull(),
    linearAssignee: text({ mode: 'json' }).$type<LinearPerson>(), // Linear's assignee when they are not on the board
    linearParent: text({ mode: 'json' }).$type<LinearRef>(), // a parent in Linear that is not on the board
    cycle: text({ mode: 'json' }).$type<Cycle>(), // Linear's cycle, read-only
    milestone: text({ mode: 'json' }).$type<{ id: string; name: string }>(), // its project's milestone, read-only
  },
  (t) => [
    uniqueIndex('issues_number').on(t.board, t.number),
    index('issues_board').on(t.board, t.status),
    index('issues_linear').on(t.linearId),
    index('issues_linear_key').on(t.linearKey),
    uniqueIndex('issues_linear_once')
      .on(t.board, t.linearId)
      .where(sql`"linearId" <> ''`), // one issue per Linear's
  ],
);

// The keys an issue had on boards it was moved from (ENG-12): they still find it.
export const redirects = sqliteTable('redirects', { key: text().primaryKey(), issue: text().notNull() });

// One end may be an issue of Linear's not on the board: its side is '' and `ref` says which.
export const relations = sqliteTable(
  'relations',
  {
    id: text().primaryKey(),
    issue: text().notNull(), // the one that blocks, or is the duplicate
    type: text().$type<'blocks' | 'related' | 'duplicate'>().notNull(),
    to: text().notNull(),
    ref: text({ mode: 'json' }).$type<LinearRef>(),
    linearId: text().notNull().default(''),
    gone: integer({ mode: 'boolean' }).notNull().default(false), // removed here; Linear's goes on the next push
  },
  (t) => [index('relations_issue').on(t.issue), index('relations_to').on(t.to)],
);

// An issue's links: pull requests and other URLs, as Linear's attachments.
export const links = sqliteTable(
  'links',
  {
    id: text().primaryKey(),
    issue: text().notNull(),
    url: text().notNull(),
    title: text().notNull().default(''),
    pr: text({ mode: 'json' }).$type<LinkPr>(), // a GitHub pull request
    by: text().notNull(), // an actor key, or linear
    at: integer().notNull(),
    linearId: text().notNull().default(''),
    gone: integer({ mode: 'boolean' }).notNull().default(false), // removed here; Linear's goes on the next push
  },
  (t) => [index('links_issue').on(t.issue)],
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
    resolved: integer().notNull().default(0), // when its thread was resolved (0 : open); on a thread's first comment
    resolvedBy: text().notNull().default(''), // who resolved it, an actor key
    linearResolved: integer({ mode: 'boolean' }).notNull().default(false), // the thread as Linear has it, last seen or sent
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
    linearId: text().notNull().default(''), // an entry of Linear's history it came from
  },
  (t) => [index('history_issue').on(t.issue, t.at), index('history_linear').on(t.linearId)],
);

// a person's Docket inbox
export const notices = sqliteTable(
  'notices',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    person: text().notNull(),
    // an invitation's board; a notice about an issue is on whichever board its issue is now
    board: text().references(() => boards.id, { onDelete: 'cascade' }),
    issue: text().references(() => issues.id, { onDelete: 'cascade' }), // null: about the board (an invitation)
    kind: text().$type<'mention' | 'reply' | 'assigned' | 'ask' | 'invite' | 'status'>().notNull(),
    comment: text().notNull().default(''),
    canceled: integer({ mode: 'boolean' }).notNull().default(false), // a status notice: canceled, else done
    by: text().notNull(),
    at: integer().notNull(),
    read: integer({ mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    index('notices_person').on(t.person, t.read),
    index('notices_issue').on(t.issue),
    index('notices_board').on(t.board),
  ],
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
    picked: text().notNull().default(''), // why the agent picked the repository ('' : the board or project named it)
    pr: text({ mode: 'json' }).$type<RunPr>(),
    ask: text({ mode: 'json' }).$type<RunAsk>(),
    halt: text({ mode: 'json' }).$type<RunHalt>(),
    wait: text({ mode: 'json' }).$type<RunWait>(), // why a queued run has not started (null: nothing names why)
    mergeAt: integer().notNull().default(0), // a merge's yes: when its Undo ends (0 : none pending)
    resumable: text().$type<Resumable>().notNull().default(''), // a failed or stopped run: what its agent can go back to
    dismissed: integer({ mode: 'boolean' }).notNull().default(false), // its owner left it: Needs you stops listing it
    seq: integer().notNull().default(0), // the newest report taken from the agent's outbox: an older one is ignored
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
  repos: text({ mode: 'json' }).$type<WorkspaceRepo[]>().notNull().default([]), // its workspace's repositories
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

// What changed, for the hub (@agentlab/platform/changes): written by the triggers db/feed.ts makes, in the same transaction as
// the change, and trimmed to the newest rows by one of them. `seq` only grows; a reader keeps the last it saw.
export const changes = sqliteTable('changes', {
  seq: integer().primaryKey({ autoIncrement: true }),
  topic: text().notNull(),
  id: text().notNull(),
  atMs: integer('at_ms').notNull(),
});
