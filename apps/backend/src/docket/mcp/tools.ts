// The Docket MCP tools, after Linear's MCP server: what an agent's chats may do on the boards its owner gave it and the
// issues assigned to it. Each is a thin wrapper over the same functions people's routes use, scoped to the calling
// agent. A person turns tools on by grant (the Tool names their hub shows); each MCP tool says which grants list it,
// and none does more than its grant did. Merging, archiving, deleting, stopping a run and the owner's decisions are
// never tools.
import {
  ESTIMATES,
  isClosedType,
  priorityRank,
  REACTIONS,
  READ_TOOLS,
  TOOLS,
  type Assignee,
  type Tool,
} from '@agentlab/core/docket-model';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  agentBoards,
  assignedTo,
  boardOf,
  findBoard,
  issueLevel,
  ownerOf,
  roleOn,
  whoKey,
  type AgentWho,
  type BoardRow,
  type IssueRow,
  type Level,
} from '../access.ts';
import { roleStatus, statusById, statusByRef, statusesOf, labelsOf, projectsOf } from '../../features/boards/index.ts';
import { comment, react, resolveThread } from '../comments.ts';
import { DocketError, type Ctx } from '../../entry/docket/ctx.ts';
import { issuesWhere } from '../db/rows.ts';
import { companions, issueLinear, issues, members } from '../db/schema.ts';
import { actorName } from '../history.ts';
import { identifier } from '../inbox.ts';
import {
  addLink,
  applyEdit,
  applyMove,
  createIssue,
  findIssue,
  issueFor,
  linkRows,
  moveIssue,
  relate,
  relationsOf,
  removeLink,
  unrelate,
  type Fields,
} from '../../features/issues/index.ts';
import { moveIssues } from '../move.ts';
import { closed, isRunning, runOf, waitingOn } from '../../features/runs/docket/index.ts';
import { countsOf } from '../shown.ts';
import { PRIORITY_NAMES, activity, blockers, branchName, brief, threads, tidy, when, whole } from './view.ts';

const ISSUE = z.string().describe('An identifier (ENG-12) or id');
const BOARD = z.string().optional().describe('A board key (ENG); without it, each of your boards');
const PRIORITY = z
  .union([z.number().int().min(0).max(4), z.enum(PRIORITY_NAMES)])
  .describe('0 none, 1 urgent, 2 high, 3 medium, 4 low (or the word)');
const FIELDS = {
  title: z.string().optional(),
  description: z.string().optional().describe('Markdown'),
  priority: PRIORITY.optional(),
  labels: z.array(z.string()).optional().describe('Replaces the labels (list_labels)'),
  assignee: z
    .string()
    .optional()
    .describe("'me', a person's @handle, an agent id, an agent's @companion (list_members), or '' for nobody"),
  estimate: z.number().int().nullable().optional().describe("Points on the board's scale (list_boards), or null"),
  due: z.string().optional().describe("YYYY-MM-DD, or ''"),
  project: z.string().optional().describe("A project's name (list_projects), or ''"),
};

type Args = Record<string, unknown>;

export interface Def {
  title: string;
  description: string;
  needs: readonly Tool[]; // listed for a chat with any of these grants
  input: z.ZodObject;
  run: (ctx: Ctx, who: AgentWho, args: Args, grants: ReadonlySet<Tool>) => unknown;
}

function str(args: Args, key: string): string {
  const v = args[key];
  return typeof v === 'string' ? v.trim() : '';
}

function num(args: Args, key: string, fallback: number, max: number): number {
  const v = args[key];
  return Math.max(1, Math.min(typeof v === 'number' ? Math.floor(v) : fallback, max));
}

function cursorOf(args: Args): number {
  const raw = str(args, 'cursor');
  if (!raw) return 0;
  if (!/^\d+$/.test(raw)) throw new DocketError('That cursor is not one Docket gave.');
  return Number(raw);
}

function priorityOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') return value;
  const at = (PRIORITY_NAMES as readonly string[]).indexOf(typeof value === 'string' ? value.toLowerCase() : '');
  if (at < 0) throw new DocketError('A priority is 0 to 4, or none, urgent, high, medium, low.');
  return at;
}

// An issue the agent may see: on a board it was given, or assigned to it.
function issueOf(ctx: Ctx, who: AgentWho, args: Args, key = 'issue', needed: Level = 'read') {
  const ref = str(args, key);
  if (!ref) throw new DocketError(`Say which issue (${key}).`);
  try {
    return issueFor(ctx, who, ref, needed);
  } catch (error) {
    if (error instanceof DocketError && error.status === 404)
      throw new DocketError(`No issue ${ref} that you can see.`);
    throw error;
  }
}

function assigneeOf(ctx: Ctx, who: AgentWho, value: unknown): Assignee | null | undefined {
  if (value === undefined) return undefined;
  const ref = (typeof value === 'string' ? value : '').trim().replace(/^@/, '').toLowerCase();
  if (!ref || ref === 'none') return null;
  if (ref === 'me' || ref === who.agent) {
    return who.companion
      ? { kind: 'agent', agent: who.agent, companion: who.companion }
      : { kind: 'agent', agent: who.agent };
  }
  const someone = ctx.people.byHandle(ref);
  if (someone) return { kind: 'person', email: someone.email };
  if (ownerOf(ctx, ref)) return { kind: 'agent', agent: ref };
  const companion = ctx.db.select().from(companions).where(eq(companions.handle, ref)).all();
  if (companion.length === 1 && companion[0]) {
    return { kind: 'agent', agent: companion[0].agent, companion: companion[0].handle };
  }
  throw new DocketError(`No one called @${ref}: list_members lists whom issues can be for.`);
}

function fieldsOf(ctx: Ctx, who: AgentWho, board: BoardRow, args: Args, issue: IssueRow | null): Fields {
  const out: Fields = {};
  if (typeof args['title'] === 'string') out.title = args['title'];
  if (typeof args['description'] === 'string') out.body = args['description'];
  if (typeof args['due'] === 'string') out.due = args['due'];
  const priority = priorityOf(args['priority']);
  if (priority !== undefined) out.priority = priority;
  if (Array.isArray(args['labels'])) out.labels = args['labels'].map(String);
  if (args['estimate'] !== undefined) out.estimate = args['estimate'] as number | null;
  if (typeof args['project'] === 'string') {
    const want = args['project'].trim().toLowerCase();
    out.project =
      projectsOf(ctx, board.id).find((p) => p.name.toLowerCase() === want || p.id === want)?.id ?? args['project'];
  }
  const assignee = assigneeOf(ctx, who, args['assignee']);
  if (assignee !== undefined) out.assignee = assignee;
  if (typeof args['parent'] === 'string') out.parent = args['parent'] ? issueOf(ctx, who, args, 'parent').issue.id : '';
  if (issue && (Array.isArray(args['add_labels']) || Array.isArray(args['remove_labels']))) {
    const gone = new Set(((args['remove_labels'] as unknown[] | undefined) ?? []).map((x) => String(x).toLowerCase()));
    const base = out.labels ?? issue.labels;
    out.labels = [
      ...base.filter((l) => !gone.has(l.toLowerCase())),
      ...((args['add_labels'] as unknown[] | undefined) ?? []).map(String),
    ];
  }
  return out;
}

// The issues the agent sees: every issue of its boards, and those assigned to it anywhere.
function visible(ctx: Ctx, who: AgentWho): IssueRow[] {
  const ids = new Set(agentBoards(ctx, who.agent).map((b) => b.board.id));
  return issuesWhere(ctx.db, eq(issues.archived, false)).filter(
    (i) => ids.has(i.board) || (assignedTo(i, who.agent) && issueLevel(ctx, who, i, boardOf(ctx, i))),
  );
}

// The boards the agent knows: those it was given, and those of issues assigned to it (as far as those go).
function knownBoards(ctx: Ctx, who: AgentWho): { board: BoardRow; level: Level; whole: boolean }[] {
  const out = agentBoards(ctx, who.agent).map((b) => ({ ...b, whole: true }));
  for (const i of visible(ctx, who)) {
    const board = boardOf(ctx, i);
    const level = issueLevel(ctx, who, i, board);
    const known = out.find((b) => b.board.id === i.board);
    if (known) {
      // an issue assigned to it can give it more than its grant on a board it was given
      if (level === 'work' && assignedTo(i, who.agent)) known.level = 'work';
    } else if (level) out.push({ board, level, whole: false });
  }
  return out;
}

function boardsArg(ctx: Ctx, who: AgentWho, args: Args): BoardRow[] {
  const known = knownBoards(ctx, who);
  const ref = str(args, 'board');
  if (!ref) return known.map((b) => b.board);
  const board = findBoard(ctx, ref);
  const found = known.find((b) => b.board.id === board?.id);
  if (!found) throw new DocketError(`No board ${ref} that you can see: list_boards lists yours.`);
  return [found.board];
}

// Per board, or the one board's list itself when one was asked for.
function perBoard(ctx: Ctx, who: AgentWho, args: Args, key: string, list: (b: BoardRow) => unknown[]) {
  const picked = boardsArg(ctx, who, args);
  if (str(args, 'board') && picked[0]) return { board: picked[0].key, [key]: list(picked[0]) };
  return { boards: picked.map((b) => ({ board: b.key, [key]: list(b) })) };
}

function workBoard(ctx: Ctx, who: AgentWho, ref: string): BoardRow {
  const mine = knownBoards(ctx, who).filter((b) => b.level === 'work');
  if (ref) {
    const board = findBoard(ctx, ref);
    const found = mine.find((b) => b.board.id === board?.id);
    if (!found) throw new DocketError(`You can't add issues to ${ref}: list_boards lists your boards.`);
    return found.board;
  }
  if (mine.length !== 1) {
    throw new DocketError(
      mine.length
        ? 'Say which board (its key): list_boards lists them.'
        : 'No board to add issues to: your owner gives you one in Docket under the board’s Settings, Members, “Your agents here” (set Work), or assigns you an issue on a board where they can work.',
    );
  }
  return mine[0]?.board as BoardRow;
}

async function newIssue(ctx: Ctx, who: AgentWho, args: Args, parent: IssueRow | null) {
  const board = parent ? boardOf(ctx, parent) : workBoard(ctx, who, str(args, 'board'));
  const status = str(args, 'status')
    ? statusByRef(ctx, board.id, str(args, 'status'))
    : roleStatus(ctx, board.id, 'backlog');
  if (!status) throw new DocketError(`No status ${str(args, 'status')}: list_statuses lists them.`);
  const fields = fieldsOf(ctx, who, board, { ...args, parent: undefined }, null);
  // unless it names someone (or 'none'), the issue is for the agent's owner, if they can be assigned on this board
  const owner = ownerOf(ctx, who.agent);
  if (fields.assignee === undefined && owner && roleOn(ctx, board, owner)) {
    fields.assignee = { kind: 'person', email: owner };
  }
  // a board synced with Linear has every issue in Linear, so this one is made there too
  const linear = board.linear.on && Boolean(board.linear.team);
  const made = await createIssue(ctx, who, board, {
    ...(parent ? { project: parent.project } : {}),
    ...fields,
    ...(parent ? { parent: parent.id } : {}),
    title: str(args, 'title'),
    status: status.id,
  });
  const where = linear
    ? 'It is made in Linear too, and gets its Linear key there.'
    : 'Docket only: this board is not synced.';
  return { ...brief(ctx, who, made), in_linear: where };
}

const DAY = 86_400_000;

// A time back from now: an ISO date or time, or a duration such as -P7D, P2W or PT12H.
function sinceOf(ctx: Ctx, text: string): number {
  const d = /^-?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/i.exec(text);
  if (d && /\d/.test(text)) {
    const [, w = '0', days = '0', h = '0', m = '0'] = d;
    return ctx.now() - (Number(w) * 7 * DAY + Number(days) * DAY + Number(h) * 3_600_000 + Number(m) * 60_000);
  }
  const at = Date.parse(text);
  if (Number.isNaN(at)) throw new DocketError('updated_since is a date (2026-11-30), a time, or a duration (-P7D).');
  return at;
}

function assigneeFilter(ctx: Ctx, who: AgentWho, raw: string): (i: IssueRow) => boolean {
  const ref = raw.trim().replace(/^@/, '').toLowerCase();
  if (ref === 'me') return (i) => assignedTo(i, who.agent);
  if (ref === 'none' || ref === '') return (i) => !i.assignee && !i.linearAssignee;
  if (ref === 'agents') return (i) => i.assignee?.kind === 'agent';
  // a person's handle, an agent's id or a companion's handle may be the same word: any of them matches
  const email = ctx.people.byHandle(ref)?.email;
  return (i) =>
    (i.assignee?.kind === 'person' && i.assignee.email === email) ||
    (i.assignee?.kind === 'agent' && (i.assignee.agent === ref || i.assignee.companion === ref)) ||
    (!i.assignee && i.linearAssignee?.name.toLowerCase() === ref);
}

const FILTERS = {
  board: z.string().optional(),
  status: z.string().optional().describe('A status name, or a type: backlog, unstarted, started, completed, canceled'),
  label: z.string().optional(),
  project: z.string().optional(),
  cycle: z.string().optional().describe("A cycle's number or name, or 'current'"),
  priority: PRIORITY.optional(),
  blocked: z.boolean().optional().describe('true: only those waiting on an open blocker; false: none'),
  closed: z.boolean().optional().describe('true: only closed; false or left out: only open (unless status says)'),
  parent: ISSUE.optional().describe('Only the sub-issues of this one'),
  updated_since: z.string().optional().describe('A date or time, or a duration back from now (-P7D)'),
  query: z.string().optional().describe('Text in the identifier, title or description'),
  order_by: z.enum(['updated', 'created', 'priority']).optional().describe('Newest first; priority: urgent first'),
  limit: z.number().int().min(1).max(100).optional().describe('Default 25'),
  cursor: z.string().optional().describe("The last answer's next_cursor"),
};

function listIssues(ctx: Ctx, who: AgentWho, args: Args) {
  const query = str(args, 'query').toLowerCase();
  const board = str(args, 'board') ? findBoard(ctx, str(args, 'board')) : undefined;
  if (str(args, 'board') && !board) throw new DocketError(`No board ${str(args, 'board')}: list_boards lists yours.`);
  const wantStatus = str(args, 'status').toLowerCase();
  const label = str(args, 'label').toLowerCase();
  const project = str(args, 'project').toLowerCase();
  const cycle = str(args, 'cycle').toLowerCase();
  const priority = priorityOf(args['priority']);
  const parent = str(args, 'parent') ? issueOf(ctx, who, args, 'parent').issue.id : '';
  const since = str(args, 'updated_since') ? sinceOf(ctx, str(args, 'updated_since')) : 0;
  const person = args['assignee'] === undefined ? undefined : assigneeFilter(ctx, who, str(args, 'assignee'));
  const today = new Date(ctx.now()).toISOString().slice(0, 10);
  const found = visible(ctx, who).filter((i) => {
    const b = boardOf(ctx, i);
    const status = statusById(ctx, b.id, i.status);
    if (board && b.id !== board.id) return false;
    if (wantStatus && status?.name.toLowerCase() !== wantStatus && status?.type !== wantStatus) return false;
    const shut = closed(ctx, i);
    if (args['closed'] === true ? !shut : shut && (args['closed'] === false || !wantStatus)) return false;
    if (label && !i.labels.some((l) => l.toLowerCase() === label)) return false;
    if (project) {
      const p = projectsOf(ctx, b.id).find((x) => x.id === i.project);
      if (!p || (p.name.toLowerCase() !== project && p.id !== project)) return false;
    }
    if (cycle) {
      const c = i.cycle;
      if (!c) return false;
      const current = c.starts.slice(0, 10) <= today && today <= c.ends.slice(0, 10);
      if (!(cycle === 'current' ? current : String(c.number) === cycle || c.name.toLowerCase() === cycle)) return false;
    }
    if (priority !== undefined && i.priority !== priority) return false;
    if (typeof args['blocked'] === 'boolean' && waitingOn(ctx, i.id).length > 0 !== args['blocked']) return false;
    if (parent && i.parent !== parent) return false;
    if (since && i.updated < since) return false;
    if (person && !person(i)) return false;
    if (query && !`${identifier(b, i)} ${i.title} ${i.body}`.toLowerCase().includes(query)) return false;
    return true;
  });
  const order = str(args, 'order_by') || 'updated';
  found.sort((a, b) => {
    if (order === 'priority') return priorityRank(a.priority) - priorityRank(b.priority) || b.updated - a.updated;
    return order === 'created' ? b.created - a.created : b.updated - a.updated;
  });
  const from = cursorOf(args);
  const limit = num(args, 'limit', 25, 100);
  const page = found.slice(from, from + limit);
  const next = from + limit < found.length ? String(from + limit) : '';
  return { issues: page.map((i) => brief(ctx, who, i)), total: found.length, ...tidy({ next_cursor: next }) };
}

function grantsSay(tool: Tool): string {
  return `that is not one of your Docket tools (${tool}): its owner has not turned it on for this chat`;
}

export const DEFS: Record<string, Def> = {
  list_issues: {
    title: 'List issues',
    description:
      'Issues you can see, filtered like Linear: assignee, status or its type, label, project, cycle, priority, blocked, closed, parent, updated since, text. Open ones unless closed or status says; newest first; paged.',
    needs: ['search_issues'],
    input: z.object({
      ...FILTERS,
      assignee: z
        .string()
        .optional()
        .describe("'me', 'none', 'agents', a person's @handle, an agent id, a @companion, or a Linear person's name"),
    }),
    run: (ctx, who, args) => listIssues(ctx, who, args),
  },
  list_my_issues: {
    title: 'List my issues',
    description: 'The issues assigned to you (in any of your companions’ roles), with the same filters as list_issues.',
    needs: ['search_issues'],
    input: z.object(FILTERS),
    run: (ctx, who, args) => listIssues(ctx, who, { ...args, assignee: 'me' }),
  },
  get_issue: {
    title: 'Get an issue',
    description:
      'The whole issue in one call: description, status and its type, closed, priority, people, labels, project, cycle, parent and sub-issues, relations grouped with their statuses, what it waits on, links and PRs, the agent run, comment threads with replies and reactions, and its recent history.',
    needs: ['get_issue'],
    input: z.object({
      issue: ISSUE,
      comments: z.number().int().min(0).max(200).optional().describe('Threads to include, newest kept (default 30)'),
      history: z.number().int().min(0).max(200).optional().describe('History entries, newest first (default 20)'),
    }),
    run: (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args);
      const n = (key: string, fallback: number) => {
        const v = args[key];
        return typeof v === 'number' ? v : fallback;
      };
      return whole(ctx, who, issue, board, { comments: n('comments', 30), history: n('history', 20) });
    },
  },
  list_comments: {
    title: 'List comments',
    description: 'An issue’s comment threads, oldest first, each with its replies and reactions; paged back in time.',
    needs: ['get_issue'],
    input: z.object({
      issue: ISSUE,
      limit: z.number().int().min(1).max(100).optional().describe('Threads (default 30), the newest'),
      cursor: z.string().optional().describe("The last answer's next_cursor: older threads"),
    }),
    run: (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args);
      const from = cursorOf(args);
      const limit = num(args, 'limit', 30, 100);
      const said = threads(ctx, who, issue.id, limit, from);
      return tidy({
        issue: identifier(board, issue),
        threads: said.threads,
        next_cursor: said.older ? String(from + limit) : '',
      });
    },
  },
  get_issue_history: {
    title: 'Get an issue’s history',
    description: 'Everything that happened to an issue, newest first: who changed what, moves, relations, runs.',
    needs: ['get_issue'],
    input: z.object({ issue: ISSUE, limit: z.number().int().min(1).max(300).optional().describe('Default 50') }),
    run: (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args);
      return { issue: identifier(board, issue), history: activity(ctx, issue, num(args, 'limit', 50, 300)) };
    },
  },
  get_branch_name: {
    title: 'Get the git branch name',
    description: 'The branch to work an issue on, as Linear names it: you/eng-12-its-title.',
    needs: ['get_issue'],
    input: z.object({ issue: ISSUE }),
    run: (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args);
      return { branch: branchName(who, identifier(board, issue), issue.title) };
    },
  },
  list_boards: {
    title: 'List boards',
    description:
      'Your boards (Docket’s teams): key, name, team or private, what you may do there, open counts, Linear sync, the pipeline and estimate scale; and you.',
    needs: ['board_info'],
    input: z.object({}),
    run: (ctx, who) => ({
      you: actorName(
        ctx,
        who.companion
          ? { kind: 'agent', agent: who.agent, companion: who.companion }
          : { kind: 'agent', agent: who.agent },
      ),
      boards: knownBoards(ctx, who).map(({ board, level, whole: given }) =>
        tidy({
          key: board.key,
          name: board.name,
          kind: board.kind,
          description: board.description,
          you_may: level === 'work' ? 'read, comment, create, edit, move' : 'read, comment',
          sees: given ? 'every issue' : 'only the issues assigned to you',
          open: countsOf(ctx, board),
          linear: board.linear.on ? `synced with Linear team ${board.linear.team}` : '',
          pipeline: board.pipeline.on
            ? `on: starts ${board.pipeline.start === 'auto' ? 'by itself' : "on its agent owner's Start"}${board.pipeline.autoPickup ? `, auto pickup by ${board.pipeline.agent}` : ''}`
            : 'off',
          estimates: [...ESTIMATES[board.estimates]],
        }),
      ),
      priorities: { 0: 'none', 1: 'urgent', 2: 'high', 3: 'medium', 4: 'low' },
      companions: ctx.companions.companionsOf([who.agent]).map((c) => ({ handle: `@${c.handle}`, name: c.name })),
    }),
  },
  list_statuses: {
    title: 'List statuses',
    description:
      'A board’s statuses in order, each with its type (backlog, unstarted, started, completed, canceled), its pipeline role, and whether it is closed.',
    needs: ['board_info'],
    input: z.object({ board: BOARD }),
    run: (ctx, who, args) =>
      perBoard(ctx, who, args, 'statuses', (b) =>
        statusesOf(ctx, b.id).map((s) =>
          tidy({ name: s.name, type: s.type, role: s.role, closed: isClosedType(s.type) }),
        ),
      ),
  },
  list_labels: {
    title: 'List labels',
    description: 'A board’s labels.',
    needs: ['board_info'],
    input: z.object({ board: BOARD }),
    run: (ctx, who, args) => perBoard(ctx, who, args, 'labels', (b) => labelsOf(ctx, b.id).map((l) => l.name)),
  },
  list_projects: {
    title: 'List projects',
    description: 'A board’s projects: name, repository, Linear milestones, and how many issues are open and closed.',
    needs: ['board_info'],
    input: z.object({ board: BOARD }),
    run: (ctx, who, args) =>
      perBoard(ctx, who, args, 'projects', (b) => {
        const all = issuesWhere(ctx.db, and(eq(issues.board, b.id), eq(issues.archived, false)));
        return projectsOf(ctx, b.id).map((p) => {
          const its = all.filter((i) => i.project === p.id);
          const done = its.filter((i) => closed(ctx, i)).length;
          return tidy({
            name: p.name,
            repo: p.repo,
            milestones: [...new Set(its.map((i) => i.milestone?.name ?? '').filter(Boolean))],
            open: its.length - done,
            closed: done,
          });
        });
      }),
  },
  list_cycles: {
    title: 'List cycles',
    description: 'A board’s cycles as Linear has them (read-only), newest first, the current one marked.',
    needs: ['board_info'],
    input: z.object({ board: BOARD }),
    run: (ctx, who, args) =>
      perBoard(ctx, who, args, 'cycles', (b) => {
        const today = new Date(ctx.now()).toISOString().slice(0, 10);
        const seen = new Map<string, { cycle: NonNullable<IssueRow['cycle']>; open: number; closed: number }>();
        for (const i of issuesWhere(ctx.db, eq(issues.board, b.id))) {
          if (!i.cycle || i.archived) continue;
          const row = seen.get(i.cycle.id) ?? { cycle: i.cycle, open: 0, closed: 0 };
          if (closed(ctx, i)) row.closed++;
          else row.open++;
          seen.set(i.cycle.id, row);
        }
        return [...seen.values()]
          .sort((x, y) => y.cycle.number - x.cycle.number)
          .map(({ cycle, open, closed: done }) =>
            tidy({
              number: cycle.number,
              name: cycle.name,
              starts: cycle.starts.slice(0, 10),
              ends: cycle.ends.slice(0, 10),
              current: cycle.starts.slice(0, 10) <= today && today <= cycle.ends.slice(0, 10) ? true : undefined,
              open,
              closed: done,
            }),
          );
      }),
  },
  list_members: {
    title: 'List members',
    description:
      'Whom a board’s issues can be for: its people (@handle, role), their agents and companions, and the Linear people (read-only) its synced issues name.',
    needs: ['board_info'],
    input: z.object({ board: BOARD }),
    run: (ctx, who, args) =>
      perBoard(ctx, who, args, 'members', (b) => {
        const emails =
          b.kind === 'private'
            ? [b.owner]
            : ctx.db
                .select({ email: members.email })
                .from(members)
                .where(eq(members.board, b.id))
                .all()
                .map((m) => m.email);
        const out: Record<string, unknown>[] = [];
        for (const email of emails) {
          const p = ctx.people.person(email);
          out.push({
            kind: 'person',
            name: p?.name ?? 'someone',
            handle: `@${p?.handle ?? ''}`,
            role: roleOn(ctx, b, email),
          });
          for (const agent of ctx.cluster().agents.filter((a) => a.owner.toLowerCase() === email)) {
            const theirs = ctx.companions.companionsOf([agent.id]).map((c) => `@${c.handle} (${c.name})`);
            out.push(
              tidy({
                kind: 'agent',
                agent: agent.id,
                owner: p?.name ?? 'someone',
                companions: theirs,
                you: agent.id === who.agent || undefined,
              }),
            );
          }
        }
        const linear = new Map<string, string>();
        const synced = ctx.db
          .select({ assignee: issues.assigneeKind, id: issueLinear.assigneeId, name: issueLinear.assigneeName })
          .from(issues)
          .innerJoin(issueLinear, eq(issueLinear.issue, issues.id))
          .where(eq(issues.board, b.id))
          .all();
        for (const i of synced) {
          if (!i.assignee && i.id) linear.set(i.id, i.name ?? '');
        }
        for (const name of new Set(linear.values()))
          out.push({ kind: 'linear', name, note: 'in Linear only: shown, not assignable' });
        return out;
      }),
  },
  create_issue: {
    title: 'Create an issue',
    description:
      'A new issue on one of your boards, in Backlog unless a status is given; under a parent if one is. Unless you name an assignee (or "none"), it is assigned to your owner. On a board synced with Linear it is made in Linear too. The result says who it is assigned to and whether it goes to Linear.',
    needs: ['create_issue'],
    input: z.object({
      board: z.string().optional().describe('A board key; needed when you work on more than one'),
      status: z.string().optional(),
      parent: ISSUE.optional(),
      ...FIELDS,
      title: z.string(),
    }),
    run: async (ctx, who, args) => {
      const parent = str(args, 'parent') ? issueOf(ctx, who, args, 'parent', 'work').issue : null;
      return newIssue(ctx, who, args, parent);
    },
  },
  create_sub_issue: {
    title: 'Create a sub-issue',
    description:
      'A new issue under another, on its board, its project kept. Assigned to your owner unless you name an assignee (or "none"); made in Linear too on a synced board. The result says who it is assigned to and whether it goes to Linear.',
    needs: ['create_sub_issue'],
    input: z.object({ parent: ISSUE, status: z.string().optional(), ...FIELDS, title: z.string() }),
    run: async (ctx, who, args) => newIssue(ctx, who, args, issueOf(ctx, who, args, 'parent', 'work').issue),
  },
  update_issue: {
    title: 'Update an issue',
    description:
      'Any of its fields: title, description, status (by name), priority, labels (or add_labels / remove_labels), assignee, estimate, due, project, parent. Cycles and milestones are Linear’s. Not its status while an agent works on it.',
    needs: ['update_issue', 'move_issue'],
    input: z.object({
      issue: ISSUE,
      ...FIELDS,
      status: z.string().optional().describe('A status name (list_statuses)'),
      before: ISSUE.optional().describe('Put it just above this issue in its status'),
      parent: z.string().optional().describe("An issue, or '' for none"),
      add_labels: z.array(z.string()).optional(),
      remove_labels: z.array(z.string()).optional(),
    }),
    run: async (ctx, who, args, grants) => {
      const { issue, board } = issueOf(ctx, who, args, 'issue', 'work');
      const moving = str(args, 'status') !== '' || str(args, 'before') !== '';
      const fields = fieldsOf(ctx, who, board, args, issue);
      const editing = Object.keys(fields).length > 0;
      if (!moving && !editing) throw new DocketError('Nothing to change.');
      if (moving && !grants.has('move_issue')) throw new DocketError(`Its status: ${grantsSay('move_issue')}.`);
      if (editing && !grants.has('update_issue')) throw new DocketError(`Its fields: ${grantsSay('update_issue')}.`);
      const status = moving
        ? str(args, 'status')
          ? statusByRef(ctx, board.id, str(args, 'status'))
          : statusById(ctx, board.id, issue.status)
        : undefined;
      if (moving && !status) throw new DocketError(`No status ${str(args, 'status')}: list_statuses lists them.`);
      if (moving && isRunning(runOf(ctx, issue))) {
        throw new DocketError('An agent is working on it: only its owner moves it now.');
      }
      const before = str(args, 'before') ? issueOf(ctx, who, args, 'before').issue.id : undefined;
      let now = editing ? await applyEdit(ctx, who, issue, board, fields, whoKey(who)) : issue;
      if (status) now = await moveIssue(ctx, who, now.id, status.id, before);
      return brief(ctx, who, findIssue(ctx, now.id) ?? now);
    },
  },
  add_relation: {
    title: 'Add a relation',
    description:
      'Relate two issues on one board, as Linear does: this one blocks, is blocked by, is related to, duplicates, or is duplicated by the other.',
    needs: ['link_issues'],
    input: z.object({
      issue: ISSUE,
      type: z.enum(['blocks', 'blocked_by', 'related', 'duplicate_of', 'duplicated_by']),
      to: ISSUE,
    }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args, 'issue', 'work');
      const other = issueOf(ctx, who, args, 'to').issue;
      const type = str(args, 'type');
      if (type === 'duplicated_by') await relate(ctx, who, other.id, 'duplicate', issue.id);
      else await relate(ctx, who, issue.id, type === 'duplicate_of' ? 'duplicate' : (type as 'blocks'), other.id);
      return {
        related: `${identifier(board, issue)} ${type.replace('_', ' ')} ${identifier(boardOf(ctx, other), other)}`,
      };
    },
  },
  remove_relation: {
    title: 'Remove a relation',
    description: 'Undo a relation between two issues (of the given type, or every one between them).',
    needs: ['link_issues'],
    input: z.object({
      issue: ISSUE,
      to: ISSUE,
      type: z.enum(['blocks', 'blocked_by', 'related', 'duplicate_of', 'duplicated_by']).optional(),
    }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args, 'issue', 'work');
      const want = str(args, 'to').toUpperCase();
      const other = findIssue(ctx, str(args, 'to'));
      const type = str(args, 'type').replace(/^duplicate_of$/, 'duplicate');
      const gone = relationsOf(ctx, issue.id).filter(
        (r) => (r.identifier.toUpperCase() === want || (other && r.issue === other.id)) && (!type || r.type === type),
      );
      if (!gone.length)
        throw new DocketError(`${identifier(board, issue)} has no such relation to ${str(args, 'to')}.`);
      for (const r of gone) await unrelate(ctx, who, issue.id, r.id);
      return { removed: gone.map((r) => `${r.type.replace('_', ' ')} ${r.identifier}`) };
    },
  },
  add_link: {
    title: 'Add a link',
    description:
      'A link on an issue, like Linear’s attachments: a pull request (GitHub PR URLs show their state) or any URL.',
    needs: ['update_issue'],
    input: z.object({ issue: ISSUE, url: z.string(), title: z.string().optional() }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args, 'issue', 'work');
      await addLink(ctx, who, issue.id, str(args, 'url'), str(args, 'title'));
      return { linked: str(args, 'url'), issue: identifier(board, issue) };
    },
  },
  remove_link: {
    title: 'Remove a link',
    description: 'Take a link off an issue, by its id (get_issue shows it) or its URL.',
    needs: ['update_issue'],
    input: z.object({ issue: ISSUE, link: z.string().describe('Its id or URL') }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args, 'issue', 'work');
      const ref = str(args, 'link');
      const link = linkRows(ctx, issue.id).find((l) => l.id === ref || l.url === ref);
      if (!link) throw new DocketError(`${identifier(board, issue)} has no link ${ref}.`);
      await removeLink(ctx, who, issue.id, link.id);
      return { removed: link.url, issue: identifier(board, issue) };
    },
  },
  move_to_board: {
    title: 'Move to another board',
    description:
      'Move issues to another board you work on: each gets a status of the same type there and a new key (the old one still finds it); comments, relations, links and history stay.',
    needs: ['move_issue'],
    input: z.object({
      issues: z.array(ISSUE).min(1).max(50),
      board: z.string().describe('The board key to move them to'),
    }),
    run: async (ctx, who, args) => {
      const refs = (args['issues'] as unknown[]).map(String);
      for (const ref of refs) issueOf(ctx, who, { issue: ref }, 'issue', 'work');
      const results = await moveIssues(ctx, who, refs, str(args, 'board'));
      return { results: results.map((r) => tidy({ issue: r.issue, moved: r.moved, now: r.to, note: r.why })) };
    },
  },
  create_comment: {
    title: 'Create a comment',
    description:
      'A comment on an issue under your name (Markdown; @handle mentions a person), or a reply in a thread: reply_to a comment id from get_issue.',
    needs: ['comment'],
    input: z.object({
      issue: ISSUE,
      body: z.string().describe('Markdown'),
      reply_to: z.string().optional().describe('A comment id: the reply joins its thread'),
    }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args);
      const { comment: said } = await comment(ctx, who, issue.id, str(args, 'body'), str(args, 'reply_to'));
      return tidy({
        comment: said.id,
        thread: said.parent || said.id,
        issue: identifier(board, issue),
        at: when(said.created),
      });
    },
  },
  resolve_thread: {
    title: 'Resolve a thread',
    description:
      'Resolve a comment thread once its point is settled (it folds to one line for people), or open it again with resolved false; comment is any comment id in the thread, from get_issue.',
    needs: ['comment'],
    input: z.object({
      comment: z.string(),
      resolved: z.boolean().optional().describe('false opens it again (default true)'),
    }),
    run: async (ctx, who, args) => {
      const on = args['resolved'] !== false;
      const { row } = await resolveThread(ctx, who, str(args, 'comment'), on);
      return { thread: row.id, resolved: on };
    },
  },
  react: {
    title: 'React',
    description: 'Toggle your reaction on a comment.',
    needs: ['react'],
    input: z.object({ comment: z.string(), emoji: z.enum(REACTIONS) }),
    run: (ctx, who, args) => {
      const row = react(ctx, who, str(args, 'comment'), str(args, 'emoji'));
      return { comment: row.id, reacted: str(args, 'emoji') };
    },
  },
  start_work: {
    title: 'Start work',
    description:
      "Assign an open, unblocked issue to yourself (in one of your companions' roles with `as`) and put it in Ready; the board's pipeline starts it.",
    needs: ['start_work'],
    input: z.object({ issue: ISSUE, as: z.string().optional().describe('One of your companions, by handle') }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args, 'issue', 'work');
      if (closed(ctx, issue)) throw new DocketError('It is closed (done or canceled): a person reopens it.');
      if (isRunning(runOf(ctx, issue))) throw new DocketError('An agent is already working on it.');
      const open = blockers(ctx, who, issue);
      if (open.length) {
        throw new DocketError(`It waits on ${open.join(', ')}: it starts once those are closed, not before.`);
      }
      const as = str(args, 'as').replace(/^@/, '').toLowerCase();
      if (as && !ctx.companions.companionsOf([who.agent]).some((c) => c.handle === as))
        throw new DocketError(`You have no companion @${as}.`);
      const assignee: Assignee = as
        ? { kind: 'agent', agent: who.agent, companion: as }
        : { kind: 'agent', agent: who.agent };
      const by = `agent:${who.agent}`;
      let now = await applyEdit(ctx, who, issue, board, { assignee }, by);
      const ready = roleStatus(ctx, board.id, 'ready');
      if (now.status !== ready.id) now = await applyMove(ctx, who, now, board, ready.id, undefined, by);
      return {
        ...brief(ctx, who, findIssue(ctx, now.id) ?? now),
        pipeline: board.pipeline.on ? board.pipeline.start : 'off',
      };
    },
  },
};

// What each grant turns on, for the person choosing on the hub.
const GRANTS: Record<Tool, { title: string; description: string }> = {
  search_issues: {
    title: 'Find issues',
    description: 'List and filter issues, and their own (list_issues, list_my_issues).',
  },
  get_issue: {
    title: 'Read issues',
    description:
      'An issue whole: relations, sub-issues, links, its run, comments and history (get_issue, list_comments, get_issue_history, get_branch_name).',
  },
  board_info: {
    title: 'Board info',
    description:
      'Boards, statuses, labels, projects, cycles and members (list_boards, list_statuses, list_labels, list_projects, list_cycles, list_members).',
  },
  create_issue: { title: 'Create issues', description: 'New issues on its boards (create_issue).' },
  update_issue: {
    title: 'Edit issues',
    description: 'Change an issue’s fields and links (update_issue, add_link, remove_link).',
  },
  move_issue: {
    title: 'Move issues',
    description: 'Change an issue’s status, or move it to another board (update_issue’s status, move_to_board).',
  },
  comment: {
    title: 'Comment',
    description: 'Comment and reply in threads, and resolve them (create_comment, resolve_thread).',
  },
  react: { title: 'React', description: 'React to comments (react).' },
  link_issues: {
    title: 'Relate issues',
    description: 'Blocks, blocked by, related, duplicates (add_relation, remove_relation).',
  },
  create_sub_issue: { title: 'Create sub-issues', description: 'New issues under another (create_sub_issue).' },
  start_work: {
    title: 'Start work',
    description: 'Take an open, unblocked issue and put it in Ready for the pipeline (start_work).',
  },
};

// Whether a chat with these grants gets this tool.
export function granted(def: Def, grants: ReadonlySet<Tool>): boolean {
  return def.needs.some((g) => grants.has(g));
}

export function writes(def: Def): boolean {
  return def.needs.some((g) => !(READ_TOOLS as readonly string[]).includes(g));
}

export function catalogue() {
  return TOOLS.map((name) => ({
    name,
    title: GRANTS[name].title,
    description: GRANTS[name].description,
    writes: !(READ_TOOLS as readonly string[]).includes(name),
  }));
}
