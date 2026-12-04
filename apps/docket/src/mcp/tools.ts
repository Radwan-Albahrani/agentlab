// The Docket MCP tools: what an agent's chats may do on the boards its owner gave it and the issues assigned to it.
// Each is a thin wrapper over the same functions people's routes use, scoped to the calling agent; merging, archiving,
// deleting, stopping a run and the owner's decisions are never tools.
import { READ_TOOLS, REACTIONS, ESTIMATES, RELATIONS, type Assignee, type Tool } from '@agentlab/docket';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  agentBoards,
  assignedTo,
  boardOf,
  canRead,
  findBoard,
  type AgentWho,
  type BoardRow,
  type IssueRow,
} from '../access.ts';
import { roleStatus, statusById, statusByRef, statusesOf, labelsOf, projectsOf } from '../boards.ts';
import { comment, react } from '../comments.ts';
import { companionsOf } from '../companions.ts';
import { DocketError, hubLink, type Ctx } from '../ctx.ts';
import { comments, issues } from '../db/schema.ts';
import { actorName } from '../history.ts';
import { identifier } from '../inbox.ts';
import {
  applyEdit,
  applyMove,
  createIssue,
  findIssue,
  issueFor,
  moveIssue,
  relate,
  relationsOf,
  type Fields,
} from '../issues.ts';
import { byHandle } from '../people.ts';
import { isRunning, runOf } from '../runs.ts';

const ISSUE = z.string().describe('The identifier (ENG-12) or id');
const FIELDS = {
  title: z.string().optional(),
  body: z.string().optional().describe('Markdown'),
  priority: z.number().int().min(0).max(4).optional().describe('0 none, 1 urgent, 2 high, 3 medium, 4 low'),
  labels: z.array(z.string()).optional().describe('Replaces the labels'),
  assignee: z.string().optional().describe("'me' (you), a person's @handle (board_info lists them), or '' for nobody"),
  estimate: z.number().int().nullable().optional().describe("Points on the board's scale (board_info)"),
  due: z.string().optional().describe("YYYY-MM-DD, or ''"),
  project: z.string().optional().describe("One of the board's projects (board_info), or ''"),
};

interface Def {
  title: string;
  description: string;
  input: z.ZodObject;
  run: (ctx: Ctx, who: AgentWho, args: Record<string, unknown>) => unknown;
}

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  return typeof v === 'string' ? v.trim() : '';
}

// An issue the agent may see: on a board it was given, or assigned to it.
function issueOf(
  ctx: Ctx,
  who: AgentWho,
  args: Record<string, unknown>,
  key = 'issue',
  needed: 'read' | 'work' = 'read',
) {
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
  if (!ref) return null;
  if (ref === 'me' || ref === who.agent) {
    return who.companion
      ? { kind: 'agent', agent: who.agent, companion: who.companion }
      : { kind: 'agent', agent: who.agent };
  }
  const someone = byHandle(ctx, ref);
  if (!someone) throw new DocketError(`No person @${ref}: board_info lists the board's people.`);
  return { kind: 'person', email: someone.email };
}

function fieldsOf(
  ctx: Ctx,
  who: AgentWho,
  board: BoardRow,
  args: Record<string, unknown>,
  issue: IssueRow | null,
): Fields {
  const out: Fields = {};
  for (const k of ['title', 'body', 'due'] as const) if (typeof args[k] === 'string') out[k] = args[k];
  if (typeof args['priority'] === 'number') out.priority = args['priority'];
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

function brief(ctx: Ctx, who: AgentWho, issue: IssueRow) {
  const board = boardOf(ctx, issue);
  const status = statusById(ctx, board.id, issue.status);
  const parent = issue.parent ? ctx.db.select().from(issues).where(eq(issues.id, issue.parent)).get() : undefined;
  const run = runOf(ctx, issue);
  return {
    identifier: identifier(board, issue),
    title: issue.title,
    board: board.key,
    status: status?.name ?? '',
    priority: issue.priority,
    labels: issue.labels,
    assignee: issue.assignee ? actorName(ctx, issue.assignee) : null,
    yours: assignedTo(issue, who.agent),
    estimate: issue.estimate,
    due: issue.due || null,
    parent: parent ? identifier(board, parent) : null,
    stage: run?.stage ?? null,
    updated: issue.updated,
    url: hubLink(ctx, `/docket/${identifier(board, issue)}`),
  };
}

// The issues the agent sees: every issue of its boards, and those assigned to it anywhere.
function visible(ctx: Ctx, who: AgentWho): IssueRow[] {
  const ids = new Set(agentBoards(ctx, who.agent).map((b) => b.board.id));
  return ctx.db
    .select()
    .from(issues)
    .where(eq(issues.archived, false))
    .all()
    .filter((i) => ids.has(i.board) || assignedTo(i, who.agent));
}

function workBoard(ctx: Ctx, who: AgentWho, ref: string): BoardRow {
  const mine = agentBoards(ctx, who.agent).filter((b) => b.level === 'work');
  if (ref) {
    const board = findBoard(ctx, ref);
    const found = mine.find((b) => b.board.id === board?.id);
    if (!found) throw new DocketError(`You can't add issues to ${ref}: board_info lists your boards.`);
    return found.board;
  }
  if (mine.length !== 1) {
    throw new DocketError(
      mine.length
        ? 'Say which board (its key): board_info lists them.'
        : 'Your owner gave you no board to add issues to.',
    );
  }
  return mine[0]?.board as BoardRow;
}

async function newIssue(ctx: Ctx, who: AgentWho, args: Record<string, unknown>, parent: IssueRow | null) {
  const board = parent ? boardOf(ctx, parent) : workBoard(ctx, who, str(args, 'board'));
  const status = str(args, 'status')
    ? statusByRef(ctx, board.id, str(args, 'status'))
    : roleStatus(ctx, board.id, 'backlog');
  if (!status) throw new DocketError(`No status ${str(args, 'status')}: board_info lists them.`);
  const fields = fieldsOf(ctx, who, board, { ...args, parent: undefined }, null);
  const made = await createIssue(ctx, who, board, {
    ...(parent ? { project: parent.project } : {}),
    ...fields,
    ...(parent ? { parent: parent.id } : {}),
    title: str(args, 'title'),
    status: status.id,
  });
  return { made: identifier(board, made), ...brief(ctx, who, made) };
}

export const DEFS: Record<Tool, Def> = {
  search_issues: {
    title: 'Search issues',
    description: 'Find issues by text, board, status, label or assignee (open ones unless include_done), newest first.',
    input: z.object({
      query: z.string().optional(),
      board: z.string().optional(),
      status: z.string().optional(),
      label: z.string().optional(),
      assignee: z.string().optional(),
      include_done: z.boolean().optional(),
      limit: z.number().int().max(50).optional(),
    }),
    run: (ctx, who, args) => {
      const query = str(args, 'query').toLowerCase();
      const board = str(args, 'board') ? findBoard(ctx, str(args, 'board')) : undefined;
      const label = str(args, 'label').toLowerCase();
      const person = args['assignee'] === undefined ? undefined : assigneeOf(ctx, who, args['assignee']);
      const limit = Math.max(1, Math.min(Number(args['limit'] ?? 20), 50));
      const found = visible(ctx, who)
        .filter((i) => {
          const b = boardOf(ctx, i);
          const status = statusById(ctx, b.id, i.status);
          const closed = status?.type === 'completed' || status?.type === 'canceled';
          const text = `${identifier(b, i)} ${i.title} ${i.body}`.toLowerCase();
          if (query && !text.includes(query)) return false;
          if (str(args, 'board') && b.id !== board?.id) return false;
          if (str(args, 'status') && status?.name.toLowerCase() !== str(args, 'status').toLowerCase()) return false;
          if (label && !i.labels.some((l) => l.toLowerCase() === label)) return false;
          if (person !== undefined && JSON.stringify(i.assignee) !== JSON.stringify(person)) return false;
          return !closed || str(args, 'status') !== '' || args['include_done'] === true;
        })
        .sort((a, b) => b.updated - a.updated);
      return { issues: found.slice(0, limit).map((i) => brief(ctx, who, i)), more: Math.max(0, found.length - limit) };
    },
  },
  get_issue: {
    title: 'Read an issue',
    description:
      'One issue: its fields, description, sub-issues, relations and comments (with their ids, for a reply or a reaction).',
    input: z.object({ issue: ISSUE }),
    run: (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args);
      const name = (id: string) => {
        const other = ctx.db.select().from(issues).where(eq(issues.id, id)).get();
        return other ? `${identifier(board, other)} ${other.title}` : id;
      };
      const said = ctx.db
        .select()
        .from(comments)
        .where(and(eq(comments.issue, issue.id), eq(comments.deleted, false)))
        .all()
        .sort((a, b) => a.created - b.created)
        .map((c) => ({
          id: c.id,
          reply_to: c.parent || null,
          author: c.author.kind === 'linear' ? c.author.name : actorName(ctx, c.author),
          body: c.body,
          created: c.created,
        }));
      const kids = ctx.db
        .select()
        .from(issues)
        .where(and(eq(issues.parent, issue.id), eq(issues.archived, false)))
        .all();
      const project = projectsOf(ctx, board.id).find((p) => p.id === issue.project);
      return {
        ...brief(ctx, who, issue),
        parent: issue.parent ? name(issue.parent) : null,
        description: issue.body,
        project: project ? { name: project.name, repo: project.repo } : null,
        pull_request: runOf(ctx, issue)?.pr?.url ?? null,
        sub_issues: kids.map((k) => `${identifier(board, k)} ${k.title}`),
        relations: relationsOf(ctx, issue.id)
          .filter((r) => {
            const other = ctx.db.select().from(issues).where(eq(issues.id, r.issue)).get();
            return other !== undefined && canRead(ctx, who, other);
          })
          .map((r) => ({ type: r.type, issue: name(r.issue) })),
        comments: said,
      };
    },
  },
  board_info: {
    title: 'Board info',
    description:
      "Your boards: each one's statuses, labels, projects, priorities, estimate scale and people; and your companions.",
    input: z.object({ board: z.string().optional() }),
    run: (ctx, who, args) => {
      const pick = str(args, 'board') ? findBoard(ctx, str(args, 'board'))?.id : undefined;
      const mine = agentBoards(ctx, who.agent).filter((b) => !pick || b.board.id === pick);
      return {
        you: actorName(
          ctx,
          who.companion
            ? { kind: 'agent', agent: who.agent, companion: who.companion }
            : { kind: 'agent', agent: who.agent },
        ),
        boards: mine.map(({ board, level }) => ({
          key: board.key,
          name: board.name,
          you_may: level === 'work' ? 'read, comment, create, edit, move' : 'read, comment',
          statuses: statusesOf(ctx, board.id).map((s) => ({ name: s.name, type: s.type, role: s.role })),
          labels: labelsOf(ctx, board.id).map((l) => l.name),
          projects: projectsOf(ctx, board.id).map((p) => p.name),
          estimates: [...ESTIMATES[board.estimates]],
        })),
        priorities: { 0: 'none', 1: 'urgent', 2: 'high', 3: 'medium', 4: 'low' },
        companions: companionsOf(ctx, [who.agent]).map((c) => ({ handle: `@${c.handle}`, name: c.name })),
      };
    },
  },
  create_issue: {
    title: 'Create an issue',
    description: 'A new issue on one of your boards (in Backlog unless a status that is not done is given).',
    input: z.object({
      board: z.string().optional(),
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
  update_issue: {
    title: "Change an issue's fields",
    description:
      'Title, description, priority, labels (or add_labels / remove_labels), assignee, estimate, due date, parent, project. Its status is move_issue.',
    input: z.object({
      issue: ISSUE,
      ...FIELDS,
      parent: z.string().optional().describe("An issue, or ''"),
      add_labels: z.array(z.string()).optional(),
      remove_labels: z.array(z.string()).optional(),
    }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args, 'issue', 'work');
      const fields = fieldsOf(ctx, who, board, args, issue);
      if (!Object.keys(fields).length) throw new DocketError('Nothing to change.');
      return brief(
        ctx,
        who,
        await applyEdit(
          ctx,
          who,
          issue,
          board,
          fields,
          `agent:${who.agent}${who.companion ? `/${who.companion}` : ''}`,
        ),
      );
    },
  },
  move_issue: {
    title: 'Move an issue',
    description:
      'To another status (board_info lists them), optionally before another issue. Not while an agent works on it.',
    input: z.object({ issue: ISSUE, status: z.string(), before: ISSUE.optional() }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args, 'issue', 'work');
      const status = statusByRef(ctx, board.id, str(args, 'status'));
      if (!status) throw new DocketError(`No status ${str(args, 'status')}: board_info lists them.`);
      const before = str(args, 'before') ? issueOf(ctx, who, args, 'before').issue.id : undefined;
      return brief(ctx, who, await moveIssue(ctx, who, issue.id, status.id, before));
    },
  },
  comment: {
    title: 'Comment',
    description: 'A comment on an issue, signed with your name, or a reply in a thread (reply_to: a comment id).',
    input: z.object({ issue: ISSUE, body: z.string().describe('Markdown'), reply_to: z.string().optional() }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args);
      const { comment: said } = await comment(ctx, who, issue.id, str(args, 'body'), str(args, 'reply_to'));
      return { comment: said.id, issue: identifier(board, issue) };
    },
  },
  react: {
    title: 'React',
    description: 'Toggle your reaction on a comment.',
    input: z.object({ comment: z.string(), emoji: z.enum(REACTIONS) }),
    run: (ctx, who, args) => {
      const row = react(ctx, who, str(args, 'comment'), str(args, 'emoji'));
      return { comment: row.id, reacted: str(args, 'emoji') };
    },
  },
  link_issues: {
    title: 'Link issues',
    description: 'A relation: this issue blocks, is blocked by, is related to, or duplicates another on its board.',
    input: z.object({ issue: ISSUE, type: z.enum([...RELATIONS, 'blocked_by']), to: ISSUE }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args, 'issue', 'work');
      const other = issueOf(ctx, who, args, 'to').issue;
      await relate(ctx, who, issue.id, args['type'] as 'blocks', other.id);
      return { linked: `${identifier(board, issue)} ${str(args, 'type')} ${identifier(board, other)}` };
    },
  },
  create_sub_issue: {
    title: 'Create a sub-issue',
    description: 'A new issue under another (its project kept).',
    input: z.object({ parent: ISSUE, status: z.string().optional(), ...FIELDS, title: z.string() }),
    run: async (ctx, who, args) => newIssue(ctx, who, args, issueOf(ctx, who, args, 'parent', 'work').issue),
  },
  start_work: {
    title: 'Start work',
    description:
      "Assign it to yourself (in one of your companions' roles with `as`) and put it in Ready; the board's pipeline starts it.",
    input: z.object({ issue: ISSUE, as: z.string().optional().describe('One of your companions, by handle') }),
    run: async (ctx, who, args) => {
      const { issue, board } = issueOf(ctx, who, args, 'issue', 'work');
      const status = statusById(ctx, board.id, issue.status);
      if (status?.type === 'completed' || status?.type === 'canceled')
        throw new DocketError('It is done or canceled: a person reopens it.');
      if (isRunning(runOf(ctx, issue))) throw new DocketError('An agent is already working on it.');
      const as = str(args, 'as').replace(/^@/, '').toLowerCase();
      if (as && !companionsOf(ctx, [who.agent]).some((c) => c.handle === as))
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

export const WRITES: ReadonlySet<Tool> = new Set(
  (Object.keys(DEFS) as Tool[]).filter((t) => !(READ_TOOLS as readonly string[]).includes(t)),
);

export function catalogue() {
  return (Object.entries(DEFS) as [Tool, Def][]).map(([name, d]) => ({
    name,
    title: d.title,
    description: d.description,
    writes: WRITES.has(name),
  }));
}
