// Docket's database: the cluster's boards, their issues and everything on them. Times are epoch milliseconds.
import {
  Ask,
  HaltShown,
  MOVE_CAUSES,
  RESUME_TO,
  STOP_CAUSES,
  Stage,
  WAITS,
  type Actor,
  type BoardKind,
  type BoardRole,
  type EstimateScale,
  type Halt,
  type MoveCause,
  type Priority,
  type ResumeTo,
  type RunWait,
  type StatusRole,
  type StatusType,
  type StopCause,
  type Tool,
} from '@agentlab/core/docket-model';
import type { WorkspaceRepo } from '@agentlab/core/docket-repo';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';

// A CHECK that a text column holds one of `values` ('' among them when it may be empty).
const oneOf = (name: string, column: AnySQLiteColumn, values: readonly string[]) =>
  check(
    name,
    sql`${column} in (${sql.join(
      values.map((v) => sql.raw(`'${v}'`)),
      sql`, `,
    )})`,
  );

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
  cursor: number; // Linear's updatedAt (ms) of the newest issue pulled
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
  archived: integer({ mode: 'boolean' }).notNull().default(false),
  created: integer().notNull(),
});

const board = () =>
  text()
    .notNull()
    .references(() => boards.id, { onDelete: 'cascade' });

export const LINEAR_STATES = ['off', 'setup', 'ok', 'error'] as const;
export const LINEAR_JOB_KINDS = ['import', 'repair'] as const;
export const LINEAR_JOB_STATES = ['running', 'done', 'error'] as const;
export const SYNC_STATES = ['ok', 'pending', 'error'] as const;

// A board's Linear sync: its settings and how the sync stands. No row: never connected (the sync is off).
export const boardLinear = sqliteTable(
  'board_linear',
  {
    board: text()
      .primaryKey()
      .references(() => boards.id, { onDelete: 'cascade' }),
    on: integer({ mode: 'boolean' }).notNull().default(false),
    team: text().notNull().default(''), // the team's id
    label: text().notNull().default(''), // '' : every issue of the team
    comments: integer({ mode: 'boolean' }).notNull().default(false),
    state: text().$type<(typeof LINEAR_STATES)[number]>().notNull().default('off'),
    note: text().notNull().default(''),
    lastOkMs: integer('last_ok_ms').notNull().default(0), // the last pull that worked
    cursorMs: integer('cursor_ms').notNull().default(0), // Linear's updatedAt of the newest issue pulled
    keyBy: text('key_by').notNull().default(''), // the person whose key it is ('' : the board's owner)
    meId: text('me_id').notNull().default(''), // the key's own Linear user ('' : not asked yet)
    meName: text('me_name').notNull().default(''),
    meEmail: text('me_email').notNull().default(''),
    meAvatar: text('me_avatar').notNull().default(''),
    repaired: integer().notNull().default(0), // the re-sync of every linked issue that last ran to the end (REPAIR_VERSION)
  },
  (t) => [oneOf('board_linear_state', t.state, LINEAR_STATES)],
);

// The teams the board's key sees, as of when it was pasted.
export const boardLinearTeams = sqliteTable(
  'board_linear_teams',
  { board: board(), id: text().notNull(), key: text().notNull(), name: text().notNull() },
  (t) => [primaryKey({ columns: [t.board, t.id] })],
);

// A board's long jobs against Linear as they go (import or re-sync); the queue holds the job itself.
export const linearJobs = sqliteTable(
  'linear_jobs',
  {
    board: board(),
    kind: text().$type<(typeof LINEAR_JOB_KINDS)[number]>().notNull(),
    state: text().$type<(typeof LINEAR_JOB_STATES)[number]>().notNull(),
    done: integer().notNull().default(0),
    total: integer().notNull().default(0),
    changed: integer().notNull().default(0), // issues it corrected
    atMs: integer('at_ms').notNull(),
    note: text().notNull().default(''),
  },
  (t) => [
    primaryKey({ columns: [t.board, t.kind] }),
    oneOf('linear_jobs_kind', t.kind, LINEAR_JOB_KINDS),
    oneOf('linear_jobs_state', t.state, LINEAR_JOB_STATES),
  ],
);

// A board's pipeline settings: how its agents start, plan, merge and how many runs at once.
export const boardPipeline = sqliteTable(
  'board_pipeline',
  {
    board: text()
      .primaryKey()
      .references(() => boards.id, { onDelete: 'cascade' }),
    on: integer({ mode: 'boolean' }).notNull(),
    start: text().$type<PipelineSettings['start']>().notNull(),
    plans: text().$type<PipelineSettings['plans']>().notNull(),
    merge: text().$type<PipelineSettings['merge']>().notNull(),
    rounds: integer().notNull(),
    wip: integer().notNull(),
    repo: text().notNull().default(''),
    agent: text().notNull().default(''), // the board's default agent ('' : none)
    autoPickup: integer('auto_pickup', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    oneOf('board_pipeline_start', t.start, ['auto', 'ask']),
    oneOf('board_pipeline_plans', t.plans, ['always', 'risky', 'never']),
    oneOf('board_pipeline_merge', t.merge, ['ask', 'low_risk', 'never']),
  ],
);

export const statuses = sqliteTable(
  'statuses',
  {
    id: text().primaryKey(),
    board: board(),
    name: text().notNull(),
    type: text().$type<StatusType>().notNull(),
    color: text().notNull(),
    position: real().notNull(),
    role: text().$type<StatusRole>(),
    linear: text().notNull().default(''),
  },
  (t) => [index('statuses_board').on(t.board)],
);

// A board's labels; an issue's are rows of issue_labels, so a rename or a removal reaches every issue.
export const labels = sqliteTable(
  'labels',
  { id: text().primaryKey(), board: board(), name: text().notNull(), color: text().notNull() },
  (t) => [uniqueIndex('labels_name').on(t.board, sql`lower(${t.name})`)],
);

export const projects = sqliteTable(
  'projects',
  {
    id: text().primaryKey(),
    board: board(),
    name: text().notNull(),
    repo: text().notNull().default(''),
    linear: text().notNull().default(''), // the Linear project it follows
  },
  (t) => [index('projects_board').on(t.board)],
);

// Linear's cycles and project milestones the board's issues are in, read-only: kept once, by Linear's id.
export const cycles = sqliteTable(
  'cycles',
  {
    id: text().primaryKey(),
    board: board(),
    linearId: text('linear_id').notNull(),
    number: integer().notNull(),
    name: text().notNull(),
    startsMs: integer('starts_ms').notNull(),
    endsMs: integer('ends_ms').notNull(),
  },
  (t) => [uniqueIndex('cycles_linear').on(t.board, t.linearId)],
);

export const milestones = sqliteTable(
  'milestones',
  { id: text().primaryKey(), board: board(), linearId: text('linear_id').notNull(), name: text().notNull() },
  (t) => [uniqueIndex('milestones_linear').on(t.board, t.linearId)],
);

export const views = sqliteTable(
  'views',
  {
    id: text().primaryKey(),
    board: board(),
    person: text().notNull(), // who made it
    shared: integer({ mode: 'boolean' }).notNull().default(false),
    name: text().notNull(),
    filters: text({ mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    group: text().notNull().default(''),
    sort: text().notNull().default(''),
    layout: text().$type<'board' | 'list'>().notNull().default('board'),
  },
  (t) => [index('views_board').on(t.board)],
);

export const members = sqliteTable(
  'members',
  { board: board(), email: text().notNull(), role: text().$type<BoardRole>().notNull() },
  (t) => [primaryKey({ columns: [t.board, t.email] }), index('members_email').on(t.email)],
);

// someone @mentioned a person not on a team board: a board owner lets them in, or not
export const invites = sqliteTable(
  'invites',
  { board: board(), email: text().notNull(), by: text().notNull(), at: integer().notNull() },
  (t) => [primaryKey({ columns: [t.board, t.email] })],
);

// a person gives their own agent a board they belong to; what it gets is capped by their role there
export const grants = sqliteTable(
  'grants',
  {
    board: board(),
    agent: text().notNull(),
    level: text().$type<'read' | 'work'>().notNull(),
    by: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.board, t.agent] }), index('grants_agent').on(t.agent)],
);

export const START_STATES = ['', 'ask', 'wip', 'blocked'] as const;
export const START_ABOUTS = ['', 'readied', 'text', 'board'] as const;

export const issues = sqliteTable(
  'issues',
  {
    id: text().primaryKey(),
    board: board(),
    number: integer().notNull(),
    title: text().notNull(),
    body: text().notNull().default(''),
    status: text()
      .notNull()
      .references(() => statuses.id),
    position: real().notNull(),
    priority: integer().$type<Priority>().notNull().default(0),
    project: text().references(() => projects.id, { onDelete: 'set null' }),
    estimate: integer(),
    dueMs: integer('due_ms'), // the due day's UTC midnight
    parent: text().references((): AnySQLiteColumn => issues.id, { onDelete: 'set null' }),
    // who it is for: a person (assignee_person), or an agent (assignee_agent), maybe in a companion's role
    assigneeKind: text('assignee_kind').$type<'' | Actor['kind']>().notNull().default(''),
    assigneePerson: text('assignee_person').notNull().default(''),
    assigneeAgent: text('assignee_agent').notNull().default(''),
    assigneeCompanion: text('assignee_companion').notNull().default(''),
    creator: text({ mode: 'json' }).$type<Actor>().notNull(),
    part: text().notNull().default(''), // the later part of a run's plan it holds ("<run>-part-<n>", '' : none)
    // a run not started yet: why it waits ('' : nothing waits), who readied it and when
    startState: text('start_state').$type<(typeof START_STATES)[number]>().notNull().default(''),
    startBy: text('start_by').notNull().default(''),
    startMs: integer('start_ms').notNull().default(0),
    startWhy: text('start_why').notNull().default(''),
    startAbout: text('start_about').$type<(typeof START_ABOUTS)[number]>().notNull().default(''),
    startAboutWho: text('start_about_who').notNull().default(''),
    approved: text({ mode: 'json' }).$type<Approved>(),
    archived: integer({ mode: 'boolean' }).notNull().default(false),
    created: integer().notNull(),
    updated: integer().notNull(),
    entered: integer().notNull(),
    cycle: text().references(() => cycles.id, { onDelete: 'set null' }),
    milestone: text().references(() => milestones.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('issues_number').on(t.board, t.number),
    index('issues_board').on(t.board, t.status),
    index('issues_parent').on(t.parent),
    index('issues_part')
      .on(t.part)
      .where(sql`"part" <> ''`),
    index('issues_assignee')
      .on(t.assigneeAgent, t.status)
      .where(sql`"archived" = 0`),
    index('issues_start')
      .on(t.startState)
      .where(sql`"start_state" <> '' and "archived" = 0`),
    oneOf('issues_assignee_kind', t.assigneeKind, ['', 'person', 'agent']),
    oneOf('issues_start_state', t.startState, START_STATES),
    oneOf('issues_start_about', t.startAbout, START_ABOUTS),
  ],
);

const ofIssue = () =>
  text()
    .notNull()
    .references(() => issues.id, { onDelete: 'cascade' });

export const issueLabels = sqliteTable(
  'issue_labels',
  {
    issue: ofIssue(),
    label: text()
      .notNull()
      .references(() => labels.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.issue, t.label] }), index('issue_labels_label').on(t.label)],
);

// An issue's link to Linear: the Linear issue it is (none yet while its first push waits) and where its sync stands.
// No row: the issue never touched Linear.
export const issueLinear = sqliteTable(
  'issue_linear',
  {
    issue: text()
      .primaryKey()
      .references(() => issues.id, { onDelete: 'cascade' }),
    linearId: text('linear_id'),
    linearKey: text('linear_key'), // Linear's identifier (ENG-12); a rename in Linear is written here and nowhere else
    url: text(),
    seenMs: integer('seen_ms').notNull().default(0), // Linear's updatedAt when last pulled or pushed
    sync: text().$type<(typeof SYNC_STATES)[number]>().notNull().default('ok'),
    note: text().notNull().default(''),
    rev: integer().notNull().default(0), // grows with each change waiting to go: a push settles only the one it read
    assigneeId: text('assignee_id'), // Linear's assignee when they are not on the board
    assigneeName: text('assignee_name'),
    assigneeEmail: text('assignee_email'),
    assigneeAvatar: text('assignee_avatar'),
    parentId: text('parent_id'), // a parent in Linear that is not on the board
    parentKey: text('parent_key'),
    parentTitle: text('parent_title'),
    parentUrl: text('parent_url'),
    parentState: text('parent_state'),
    parentType: text('parent_type'),
  },
  (t) => [
    index('issue_linear_id').on(t.linearId),
    index('issue_linear_key').on(t.linearKey),
    oneOf('issue_linear_sync', t.sync, SYNC_STATES),
  ],
);

// Every value Docket sent to Linear and when, with Linear's own clock for it: a pulled change equal to one of these, no
// newer than its remote time, is Docket's own echo (or older than it), never someone's move.
export const linearPushes = sqliteTable(
  'linear_pushes',
  {
    issue: ofIssue(),
    field: text().notNull(),
    value: text().notNull(),
    pushedMs: integer('pushed_ms').notNull(),
    remoteUpdatedMs: integer('remote_updated_ms').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.issue, t.field, t.pushedMs] }),
    index('linear_pushes_recent').on(t.issue, t.field, sql`${t.pushedMs} desc`),
  ],
);

// The keys an issue had on boards it was moved from (ENG-12): they still find it.
export const redirects = sqliteTable('redirects', { key: text().primaryKey(), issue: ofIssue() }, (t) => [
  index('redirects_issue').on(t.issue),
]);

// One end may be an issue of Linear's not on the board: its side is '' and `ref` says which.
export const relations = sqliteTable(
  'relations',
  {
    id: text().primaryKey(),
    issue: text().notNull(), // the one that blocks, or is the duplicate; '' when only Linear has it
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
    issue: ofIssue(),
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
  { issue: ofIssue(), email: text().notNull(), on: integer({ mode: 'boolean' }).notNull() },
  (t) => [primaryKey({ columns: [t.issue, t.email] })],
);

export const comments = sqliteTable(
  'comments',
  {
    id: text().primaryKey(),
    issue: ofIssue(),
    parent: text().notNull().default(''), // the thread's first comment ('' : it starts one); one level
    body: text().notNull(),
    author: text({ mode: 'json' }).$type<CommentAuthor>().notNull(),
    // what the author says, read out of it for queries: an agent's comment is found by these
    authorKind: text('author_kind').generatedAlwaysAs(sql`json_extract(author, '$.kind')`, { mode: 'virtual' }),
    authorAgent: text('author_agent').generatedAlwaysAs(sql`json_extract(author, '$.agent')`, { mode: 'virtual' }),
    authorCompanion: text('author_companion').generatedAlwaysAs(
      sql`coalesce(json_extract(author, '$.companion'), '')`,
      {
        mode: 'virtual',
      },
    ),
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
  (t) => [
    index('comments_issue').on(t.issue, t.created),
    index('comments_parent').on(t.issue, t.parent),
    index('comments_linear').on(t.linearId),
  ],
);

export const reactions = sqliteTable(
  'reactions',
  {
    comment: text()
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    emoji: text().notNull(),
    who: text().notNull(),
    name: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.comment, t.emoji, t.who] })],
);

export const history = sqliteTable(
  'history',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    issue: ofIssue(),
    at: integer().notNull(),
    kind: text().notNull(),
    by: text().notNull(),
    from: text().notNull().default(''),
    to: text().notNull().default(''),
    detail: text().notNull().default(''),
    linearId: text().notNull().default(''), // an entry of Linear's history it came from
    cause: text().$type<'' | MoveCause>().notNull().default(''), // a move's: who or what moved it ('' : not a move)
  },
  (t) => [
    index('history_issue').on(t.issue, t.at),
    index('history_linear').on(t.linearId),
    oneOf('history_cause', t.cause, ['', ...MOVE_CAUSES]),
  ],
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
    issue: ofIssue(),
    comment: text()
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    root: text()
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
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
  (t) => [index('mention_runs_issue').on(t.issue), index('mention_runs_thread').on(t.issue, t.root, t.by, t.asked)],
);

export const REQUEST_KINDS = ['start', 'stop', 'decide', 'resume', 'steer'] as const;
export const REQUEST_CAUSES = ['person', 'board', 'unassigned', 'archived'] as const; // never Linear's own change
export const REQUEST_STATES = ['queued', 'sent', 'refused', 'done'] as const;

// A pipeline run of an issue on its assignee agent, as its agent last reported it: written by the report handler
// alone, in the order of the agent's `seq`. Three columns are Docket's own: `attempt` (what it asked of the agent),
// `merge_at_ms` (a merge's yes waits out its Undo) and `dismissed` (its owner left it).
export const runView = sqliteTable(
  'run_view',
  {
    id: text().primaryKey(),
    issueId: text('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    agent: text().notNull(),
    companionId: text('companion_id').notNull().default(''),
    attempt: integer().notNull(),
    stage: text().$type<Stage>().notNull(),
    detail: text().notNull().default(''),
    picked: text().notNull().default(''), // why the agent picked the repository ('' : the board or project named it)
    prRepo: text('pr_repo').notNull().default(''),
    prNumber: integer('pr_number').notNull().default(0),
    prUrl: text('pr_url').notNull().default(''), // '' : no pull request
    askKind: text('ask_kind').$type<'' | Ask>().notNull().default(''),
    askText: text('ask_text').notNull().default(''),
    askMs: integer('ask_ms').notNull().default(0),
    haltState: text('halt_state').$type<'' | Halt>().notNull().default(''), // a stopping, stopped or failed run's chats
    haltWhy: text('halt_why').notNull().default(''),
    haltMs: integer('halt_ms').notNull().default(0),
    waitKind: text('wait_kind').$type<'' | RunWait['why']>().notNull().default(''), // why a queued run has not started
    waitUntilMs: integer('wait_until_ms').notNull().default(0),
    waitAhead: integer('wait_ahead').notNull().default(0),
    resumeTo: text('resume_to').$type<ResumeTo>().notNull().default(''), // where an over run can be taken back to
    stopCause: text('stop_cause').$type<StopCause>().notNull().default(''),
    stopBy: text('stop_by').notNull().default(''), // the person (email) or the service that ended it
    seq: integer().notNull().default(0), // the newest report taken from the agent's outbox: an older one is ignored
    mergeAtMs: integer('merge_at_ms').notNull().default(0), // a merge's yes: when its Undo ends (0 : none pending)
    dismissed: integer({ mode: 'boolean' }).notNull().default(false),
    startedMs: integer('started_ms').notNull(),
    updatedMs: integer('updated_ms').notNull(),
  },
  (t) => [
    index('run_view_issue').on(t.issueId, t.startedMs),
    index('run_view_agent').on(t.agent, t.stage),
    oneOf('run_view_stage', t.stage, Stage.options),
    oneOf('run_view_ask_kind', t.askKind, ['', ...Ask.options]),
    oneOf('run_view_halt_state', t.haltState, ['', ...HaltShown.options]),
    oneOf('run_view_wait_kind', t.waitKind, ['', ...WAITS]),
    oneOf('run_view_resume_to', t.resumeTo, RESUME_TO),
    oneOf('run_view_stop_cause', t.stopCause, STOP_CAUSES),
  ],
);

// What Docket asks of a run, a row each, by run id: its only write about a run's execution. The stage stays what the
// agent reported, and "stopping" on a card is an open stop shown over it. queued: waiting to be sent (a stop: to be
// OK'd by the agent's owner); sent: the agent has it; refused: it did not get through, or its owner said no (why);
// done: a report showed it taken.
export const runRequests = sqliteTable(
  'run_requests',
  {
    id: text().primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runView.id, { onDelete: 'cascade' }),
    kind: text().$type<(typeof REQUEST_KINDS)[number]>().notNull(),
    cause: text().$type<(typeof REQUEST_CAUSES)[number]>().notNull(),
    by: text().notNull(), // the actor key of whoever asked
    payload: text({ mode: 'json' }).$type<RequestPayload>().notNull(),
    state: text().$type<(typeof REQUEST_STATES)[number]>().notNull(),
    why: text().notNull().default(''),
    createdMs: integer('created_ms').notNull(),
    sentMs: integer('sent_ms').notNull().default(0),
  },
  (t) => [
    index('run_requests_open').on(t.runId, t.state),
    oneOf('run_requests_kind', t.kind, REQUEST_KINDS),
    oneOf('run_requests_cause', t.cause, REQUEST_CAUSES),
    oneOf('run_requests_state', t.state, REQUEST_STATES),
  ],
);

// What a request carries besides its kind: a decide's ask and the text of the ask it answered, a stop that waits for
// its owner's yes, a steer's comment.
export interface RequestPayload {
  ask?: Ask;
  askText?: string;
  yes?: boolean;
  text?: string;
  waitsOwner?: boolean;
  comment?: string;
}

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
    agent: text()
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    handle: text().notNull(),
    name: text().notNull(),
    tools: text({ mode: 'json' }).$type<Tool[]>().notNull(),
    bot: text().notNull().default(''),
  },
  (t) => [primaryKey({ columns: [t.agent, t.handle] }), index('companions_handle').on(t.handle)],
);

// What changed, for the hub (@agentlab/platform/changes): written by the triggers db/feed.ts makes, in the same transaction as
// the change, and trimmed to the newest rows by one of them. `seq` only grows; a reader keeps the last it saw.
export const changes = sqliteTable('changes', {
  seq: integer().primaryKey({ autoIncrement: true }),
  topic: text().notNull(),
  id: text().notNull(),
  atMs: integer('at_ms').notNull(),
});
