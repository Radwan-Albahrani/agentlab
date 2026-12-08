// How the Docket MCP tools show issues to a model: compact JSON with empty fields left out, times as ISO minutes,
// people by name and handle (never an email), and only what the calling agent may read.
import { and, eq } from 'drizzle-orm';
import { assignedTo, boardOf, canRead, whoKey, type AgentWho, type BoardRow, type IssueRow } from '../access.ts';
import { projectsOf, statusById } from '../../features/boards/index.ts';
import { commentsOf } from '../comments.ts';
import { hubLink, type Ctx } from '../../entry/docket/ctx.ts';
import { issueById, issuesWhere } from '../db/rows.ts';
import { issues } from '../db/schema.ts';
import { actorName, historyOf, nameOf } from '../history.ts';
import { followers, identifier } from '../inbox.ts';
import { linkRows, refView, relationsOf } from '../../features/issues/index.ts';
import { closed, runOf, startWhy, waitingOn } from '../../features/runs/docket/index.ts';

export const PRIORITY_NAMES = ['none', 'urgent', 'high', 'medium', 'low'] as const;

type Out = Record<string, unknown>;

// Leaves out undefined, null, '', [] and {} so a model reads only what is there.
export function tidy(value: Out): Out {
  const out: Out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v) ? !v.length : typeof v === 'object' && !Object.keys(v).length) continue;
    out[k] = v;
  }
  return out;
}

export function when(ms: number): string {
  return ms ? new Date(ms).toISOString().replace(/:\d\d\.\d{3}Z$/, 'Z') : '';
}

function fetchIssue(ctx: Ctx, id: string): IssueRow | undefined {
  return id ? issueById(ctx.db, id) : undefined;
}

export function assigneeView(ctx: Ctx, issue: IssueRow): Out | null {
  const a = issue.assignee;
  if (a?.kind === 'person') {
    const p = ctx.people.person(a.email);
    return tidy({ kind: 'person', name: p?.name ?? a.email, handle: p?.handle ? `@${p.handle}` : '' });
  }
  if (a?.kind === 'agent') {
    return tidy({
      kind: 'agent',
      agent: a.agent,
      companion: a.companion ? `@${a.companion}` : '',
      name: actorName(ctx, a),
    });
  }
  if (issue.linearAssignee)
    return { kind: 'linear', name: issue.linearAssignee.name, note: 'in Linear only, read-only' };
  return null;
}

// The open blockers by identifier (Linear-only ones too: they are the board's); one the agent may not read is counted.
export function blockers(ctx: Ctx, who: AgentWho, issue: IssueRow): string[] {
  const open = new Set(waitingOn(ctx, issue.id));
  const ends = relationsOf(ctx, issue.id).filter((r) => r.type === 'blocked_by' && open.has(r.identifier));
  const shown = ends.filter((r) => readable(ctx, who, r.issue)).map((r) => r.identifier);
  const hidden = ends.length - shown.length;
  return hidden ? [...shown, `${hidden} issue${hidden > 1 ? 's' : ''} you can't see`] : shown;
}

function readable(ctx: Ctx, who: AgentWho, id: string): boolean {
  if (!id) return true; // only in Linear: shown as the board's sync keeps it
  const other = fetchIssue(ctx, id);
  return other !== undefined && !other.archived && canRead(ctx, who, other);
}

// One issue in a line's worth of fields: what list tools return.
export function brief(ctx: Ctx, who: AgentWho, issue: IssueRow): Out {
  const board = boardOf(ctx, issue);
  const status = statusById(ctx, board.id, issue.status);
  const parent = fetchIssue(ctx, issue.parent);
  const run = runOf(ctx, issue);
  return tidy({
    identifier: identifier(board, issue),
    title: issue.title,
    board: board.key,
    status: status?.name ?? '',
    status_type: status?.type ?? '',
    closed: closed(ctx, issue),
    priority: issue.priority ? PRIORITY_NAMES[issue.priority] : '',
    assignee: assigneeView(ctx, issue),
    mine: assignedTo(issue, who.agent),
    labels: issue.labels,
    project: projectsOf(ctx, board.id).find((p) => p.id === issue.project)?.name ?? '',
    cycle: issue.cycle ? issue.cycle.name || `Cycle ${issue.cycle.number}` : '',
    estimate: issue.estimate,
    due: issue.due,
    parent: parent && readable(ctx, who, parent.id) ? identifier(board, parent) : '',
    waiting_on: blockers(ctx, who, issue),
    stage: run?.stage ?? '',
    updated: when(issue.updated),
    url: hubLink(ctx, `/docket/${identifier(board, issue)}`),
  });
}

function refOut(r: ReturnType<typeof refView>): Out {
  return tidy({
    identifier: r.identifier,
    title: r.title,
    status: r.state,
    closed: r.closed,
    linear_only: r.issue ? undefined : true,
  });
}

// Relation types as Linear names them, in the order a model should read them.
const GROUPS = [
  ['blocked_by', 'blocked_by'],
  ['blocks', 'blocks'],
  ['related', 'related'],
  ['duplicate', 'duplicate_of'],
  ['duplicated_by', 'duplicated_by'],
] as const;

// Relations grouped as Linear shows them, each end with its status.
export function relationGroups(ctx: Ctx, who: AgentWho, issue: IssueRow): Out {
  const all = relationsOf(ctx, issue.id).filter((r) => readable(ctx, who, r.issue));
  const out: Out = {};
  for (const [type, group] of GROUPS) out[group] = all.filter((r) => r.type === type).map(refOut);
  return tidy(out);
}

type CommentShown = ReturnType<typeof commentsOf>[number];

function commentOut(c: CommentShown, mine: (c: CommentShown) => boolean): Out {
  const reactions: Record<string, string[]> = {};
  for (const r of c.reactions) reactions[r.emoji] = r.people;
  return tidy({
    id: c.id,
    author: c.authorName,
    at: when(c.created),
    edited: c.edited ? when(c.edited) : '',
    body: c.deleted ? '(deleted)' : c.body,
    reactions: Object.keys(reactions).length ? reactions : null,
    yours: mine(c) || undefined,
    from_linear: c.linear || undefined,
  });
}

// The issue's comment threads, oldest first, each a first comment with its replies; `limit` keeps the newest threads.
export function threads(ctx: Ctx, who: AgentWho, issueId: string, limit: number, offset = 0) {
  const all = commentsOf(ctx, issueId, whoKey(who));
  const mine = (c: CommentShown) => c.author.kind === 'agent' && c.author.agent === who.agent;
  const roots = all.filter((c) => !c.parent);
  const end = Math.max(0, roots.length - offset);
  const start = Math.max(0, end - limit);
  const shown = roots.slice(start, end).map((root) => ({
    ...commentOut(root, mine),
    ...tidy({
      resolved: root.resolved ? { at: when(root.resolved), by: root.resolvedBy } : null,
      replies: all.filter((c) => c.parent === root.id).map((c) => commentOut(c, mine)),
    }),
  }));
  return { threads: shown, older: start, comments: all.filter((c) => !c.deleted).length };
}

const FIELD: Record<string, string> = { body: 'description', due: 'due date' };
const SKIPPED = new Set(['commented', 'comment_deleted', 'reordered']); // comments are in the threads
const RELATED: Record<string, string> = {
  blocks: 'as blocking',
  blocked_by: 'as blocked by',
  related: 'as related to',
  duplicate: 'as a duplicate of',
  duplicated_by: 'as duplicated by',
};

// One history entry in a line, as the hub's timeline says it: "moved it from Backlog to Ready".
function said(h: { kind: string; from: string; to: string; detail: string }): string {
  const plain = (s: string) => s.replace(/_/g, ' ');
  switch (h.kind) {
    case 'created':
      return `created it${h.to ? ` in ${h.to}` : ''}`;
    case 'moved':
      return h.from ? `moved it from ${h.from} to ${h.to}` : `moved it to ${h.to}`;
    case 'moved_board':
      return `moved it to another board: ${h.from} is now ${h.to}`;
    case 'edited': {
      const field = FIELD[h.detail] ?? h.detail;
      if (h.detail === 'body') return 'changed the description';
      if (h.detail === 'priority') return `set the priority to ${PRIORITY_NAMES[Number(h.to)] ?? h.to}`;
      if (h.from && h.to) return `changed the ${field} from ${h.from} to ${h.to}`;
      return h.to ? `set the ${field} to ${h.to}` : `cleared the ${field}${h.from ? ` (was ${h.from})` : ''}`;
    }
    case 'related':
      return `marked it ${RELATED[h.from] ?? plain(h.from)} ${h.to}`;
    case 'unrelated':
      return `removed the relation ${plain(h.from)} ${h.to}`;
    case 'linked':
      return `linked ${h.to}${h.detail && h.detail !== h.to ? ` (${h.detail})` : ''}`;
    case 'unlinked':
      return `removed the link ${h.from}`;
    case 'stage':
      return `run: ${h.to || 'idle'}${h.detail ? `: ${h.detail}` : ''}`;
    default: {
      const what = [plain(h.kind), h.detail].filter(Boolean).join(': ');
      return h.from || h.to ? `${what} (${h.from || '—'} → ${h.to || '—'})` : what;
    }
  }
}

export function activity(ctx: Ctx, issue: IssueRow, limit: number): Out[] {
  const projects = new Map(projectsOf(ctx, issue.board).map((p) => [p.id, p.name]));
  // people by name, projects by name, as the hub shows them
  const shown = (value: string, field: string) =>
    /^[^@\s]+@[^@\s]+$/.test(value)
      ? (ctx.people.person(value)?.name ?? 'someone')
      : field === 'project'
        ? (projects.get(value) ?? value)
        : value;
  return historyOf(ctx, issue.id)
    .filter((h) => !SKIPPED.has(h.kind))
    .slice(0, limit)
    .map((h) => ({
      at: when(h.at),
      by: h.by,
      what: said({ ...h, from: shown(h.from, h.detail), to: shown(h.to, h.detail) }),
    }));
}

function linksOut(ctx: Ctx, issue: IssueRow): Out[] {
  const run = runOf(ctx, issue);
  const out = linkRows(ctx, issue.id).map((l) =>
    tidy({
      id: l.id,
      title: l.title,
      url: l.url,
      pr: l.pr ? `${l.pr.repo}#${l.pr.number} ${l.pr.state}`.trim() : '',
      by: nameOf(ctx, l.by),
    }),
  );
  if (run?.pr && !out.some((l) => l['url'] === run.pr?.url)) {
    out.push({
      title: `${run.pr.repo}#${run.pr.number}`,
      url: run.pr.url,
      pr: `${run.pr.repo}#${run.pr.number} (its run's)`,
    });
  }
  return out;
}

export interface WholeOpts {
  comments: number;
  history: number;
}

// The whole issue in one answer: what get_issue returns.
export function whole(ctx: Ctx, who: AgentWho, issue: IssueRow, board: BoardRow, opts: WholeOpts): Out {
  const kids = issuesWhere(ctx.db, and(eq(issues.parent, issue.id), eq(issues.archived, false)))
    .filter((k) => canRead(ctx, who, k))
    .sort((a, b) => a.number - b.number);
  const run = runOf(ctx, issue);
  const project = projectsOf(ctx, board.id).find((p) => p.id === issue.project);
  const said = threads(ctx, who, issue.id, opts.comments);
  const parentOk = issue.linearParent !== null || readable(ctx, who, issue.parent);
  const done = kids.filter((k) => closed(ctx, k)).length;
  return tidy({
    ...brief(ctx, who, issue),
    description: issue.body,
    board: tidy({ key: board.key, name: board.name, kind: board.kind }),
    project: project ? tidy({ name: project.name, repo: project.repo, milestone: issue.milestone?.name ?? '' }) : null,
    cycle: issue.cycle
      ? tidy({
          number: issue.cycle.number,
          name: issue.cycle.name,
          starts: issue.cycle.starts.slice(0, 10),
          ends: issue.cycle.ends.slice(0, 10),
        })
      : null,
    creator: actorName(ctx, issue.creator),
    created: when(issue.created),
    linear: issue.linearKey ? { key: issue.linearKey, url: issue.linearUrl } : null,
    parent:
      (issue.parent || issue.linearParent) && parentOk ? refOut(refView(ctx, issue.parent, issue.linearParent)) : null,
    sub_issues: kids.length
      ? {
          progress: `${done} of ${kids.length} closed`,
          issues: kids.map((k) => ({
            ...refOut(refView(ctx, k.id, null)),
            ...tidy({ assignee: assigneeView(ctx, k)?.['name'] }),
          })),
        }
      : null,
    relations: relationGroups(ctx, who, issue),
    links: linksOut(ctx, issue),
    run:
      run || issue.start
        ? tidy({
            agent: run ? (run.companion ? `${run.agent} as @${run.companion}` : run.agent) : '',
            stage: run?.stage ?? '',
            step: run?.detail ?? '',
            attempt: run?.attempt,
            asks: run?.ask ? `${run.ask.kind}: ${run.ask.text}` : '',
            pending_start: issue.start
              ? `${issue.start.state}: ${issue.start.about ? startWhy(ctx, issue.start.about) : issue.start.why}`
              : '',
            started: run ? when(run.started) : '',
          })
        : null,
    subscribers: followers(ctx, issue.id).map((email) => ctx.people.person(email)?.name ?? 'someone'),
    comments: said.comments,
    threads: said.threads,
    older_threads: said.older || undefined,
    history: activity(ctx, issue, opts.history),
  });
}

// Linear's git branch name: who/eng-12-the-title.
export function branchName(who: AgentWho, ident: string, title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/, '');
  return `${who.agent}/${[ident.toLowerCase(), slug].filter(Boolean).join('-')}`;
}
