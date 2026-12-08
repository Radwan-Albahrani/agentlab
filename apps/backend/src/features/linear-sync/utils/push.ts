// Pushing to Linear: an issue as it is here, made in Linear when it is not there yet, then its links and comments.
import { and, eq, or } from 'drizzle-orm';
import { ownerOf, type BoardRow, type IssueRow } from '../../../docket/access.ts';
import type { Ctx } from '../../../entry/docket/ctx.ts';
import { issueById } from '../../../docket/db/rows.ts';
import { comments, issueLinear, links, projects, relations, type LinearPerson } from '../../../docket/db/schema.ts';
import { actorName, log } from '../../../docket/history.ts';
import { statusById } from '../../boards/index.ts';
import type { IssueInput, LinearApi, LinearStateRow } from '../linear.client.ts';
import { recordPush, revisionOf, saveLink } from '../../../docket/db/linear.ts';
import { endPush } from './store.ts';
import { apiFor, fresh, type LinearDeps } from './deps.ts';
import { keyOwner, meOf } from './people.ts';
import { linearStateOf } from './states.ts';

// The Linear id of an issue of the board, '' when it is not in Linear.
function remoteIdOf(ctx: Ctx, issue: string): string {
  return (
    ctx.db.select({ id: issueLinear.linearId }).from(issueLinear).where(eq(issueLinear.issue, issue)).get()?.id ?? ''
  );
}

function inputOf(
  ctx: Ctx,
  board: BoardRow,
  issue: IssueRow,
  states: LinearStateRow[],
  labelIds: Map<string, string>,
): IssueInput {
  const status = statusById(ctx, board.id, issue.status);
  const state = status ? linearStateOf(status, states) : undefined;
  const names = board.linear.label ? [...issue.labels, board.linear.label] : issue.labels;
  const parent = issue.parent ? remoteIdOf(ctx, issue.parent) : '';
  const project = issue.project
    ? ctx.db.select().from(projects).where(eq(projects.id, issue.project)).get()
    : undefined;
  return {
    title: issue.title,
    description: issue.body,
    priority: issue.priority,
    estimate: issue.estimate,
    dueDate: issue.due || null,
    stateId: state?.id ?? '',
    labelIds: names.map((n) => labelIds.get(n.toLowerCase())).filter((x): x is string => x !== undefined),
    ...(issue.parent ? (parent ? { parentId: parent } : {}) : { parentId: issue.linearParent?.id ?? null }),
    ...(issue.project ? (project?.linear ? { projectId: project.linear } : {}) : { projectId: null }),
  };
}

// The Linear user the issue is for: the key's own for its owner (or their agents), a member by email; someone only
// Linear knows stays. undefined: nobody Linear knows, so Linear's assignee stays as it is.
function assigneeIdOf(ctx: Ctx, board: BoardRow, issue: IssueRow, me: LinearPerson, users: LinearPerson[]) {
  if (!issue.assignee) return issue.linearAssignee?.id ?? null;
  const email = issue.assignee.kind === 'person' ? issue.assignee.email : ownerOf(ctx, issue.assignee.agent);
  if (email === keyOwner(board)) return me.id;
  return users.find((u) => u.email === email)?.id;
}

// The relations and links Linear lacks, or still has after they went here.
async function pushLinks(ctx: Ctx, api: LinearApi, issue: IssueRow): Promise<void> {
  const ends = (id: string) => (id ? remoteIdOf(ctx, id) : '');
  const rows = ctx.db
    .select()
    .from(relations)
    .where(or(eq(relations.issue, issue.id), eq(relations.to, issue.id)))
    .all();
  for (const r of rows) {
    if (r.gone) {
      await api.deleteRelation(r.linearId);
      ctx.db.delete(relations).where(eq(relations.id, r.id)).run();
      continue;
    }
    if (r.linearId) continue;
    const from = r.issue ? ends(r.issue) : (r.ref?.id ?? '');
    const to = r.to ? ends(r.to) : (r.ref?.id ?? '');
    if (!from || !to) continue; // its other end is not in Linear
    const id = await api.createRelation(from, to, r.type);
    ctx.db.update(relations).set({ linearId: id }).where(eq(relations.id, r.id)).run();
  }
  for (const l of ctx.db.select().from(links).where(eq(links.issue, issue.id)).all()) {
    if (l.gone) {
      await api.deleteLink(l.linearId);
      ctx.db.delete(links).where(eq(links.id, l.id)).run();
    } else if (!l.linearId) {
      const id = await api.createLink(issue.linearId, l.url, l.title);
      ctx.db.update(links).set({ linearId: id }).where(eq(links.id, l.id)).run();
    }
  }
}

// The issue's comments Linear lacks: people's, and agents' their owners shared, new, edited or deleted since.
async function pushComments(ctx: Ctx, api: LinearApi, issue: string, remote: string): Promise<void> {
  const rows = ctx.db
    .select()
    .from(comments)
    .where(eq(comments.issue, issue))
    .all()
    .filter((c) => c.author.kind === 'person' || c.shared)
    .sort((a, b) => a.created - b.created);
  for (const c of rows) {
    const body = `**${c.author.kind === 'linear' ? c.author.name : actorName(ctx, c.author)}:** ${c.body}`;
    if (!c.linearId && !c.deleted) {
      const parent = c.parent ? ctx.db.select().from(comments).where(eq(comments.id, c.parent)).get() : undefined;
      const id = await api.createComment(remote, body, parent?.linearId || undefined);
      ctx.db.update(comments).set({ linearId: id, linearPending: '' }).where(eq(comments.id, c.id)).run();
    } else if (c.linearPending === 'delete') {
      await api.deleteComment(c.linearId);
      ctx.db.update(comments).set({ linearPending: '' }).where(eq(comments.id, c.id)).run();
    } else if (c.linearPending === 'update' && !c.deleted) {
      await api.updateComment(c.linearId, body);
      ctx.db.update(comments).set({ linearPending: '' }).where(eq(comments.id, c.id)).run();
    }
  }
  // threads resolved or opened again here, Linear's own ones too
  const threads = ctx.db
    .select()
    .from(comments)
    .where(and(eq(comments.issue, issue), eq(comments.parent, '')))
    .all();
  for (const t of threads) {
    const resolved = t.resolved > 0;
    if (!t.linearId || t.deleted || resolved === t.linearResolved) continue;
    await (resolved ? api.resolveComment(t.linearId) : api.unresolveComment(t.linearId));
    ctx.db.update(comments).set({ linearResolved: resolved }).where(eq(comments.id, t.id)).run();
  }
}

// One push: the issue as it is now (made in Linear if it is not there yet), then the comments Linear lacks. The values
// sent go to the ledger with Linear's own time for them; the push settles only the revision it read, so an edit made
// meanwhile stays pending for the push it queued.
export async function push(ctx: Ctx, deps: LinearDeps, boardId: string, issueId: string): Promise<void> {
  const board = fresh(ctx, boardId);
  const issue = issueById(ctx.db, issueId);
  if (!issue || !board.linear.on || !board.linear.team) return;
  const api = apiFor(deps, board);
  const rev = revisionOf(ctx.db, issue.id);
  try {
    const { states, labels } = await api.states(board.linear.team);
    const labelIds = new Map(labels.map((l) => [l.name.toLowerCase(), l.id]));
    const me = await meOf(ctx, api, board);
    const assigneeId = assigneeIdOf(ctx, board, issue, me, issue.assignee ? await api.users() : []);
    const input = {
      ...inputOf(ctx, board, issue, states, labelIds),
      ...(assigneeId === undefined ? {} : { assigneeId }),
    };
    const remote = issue.linearId
      ? await api.updateIssue(issue.linearId, { ...input, teamId: board.linear.team })
      : await api.createIssue(board.linear.team, input);
    if (!issue.linearId) log(ctx, issue.id, 'synced', 'linear', '', remote.identifier, 'made in Linear');
    const pushedMs = ctx.now();
    const remoteUpdatedMs = Date.parse(remote.updatedAt);
    recordPush(ctx.db, issue.id, 'state', { value: input.stateId, pushedMs, remoteUpdatedMs });
    if (assigneeId !== undefined) {
      recordPush(ctx.db, issue.id, 'assignee', { value: assigneeId ?? '', pushedMs, remoteUpdatedMs });
    }
    saveLink(ctx.db, issue.id, {
      linearId: remote.id,
      linearKey: remote.identifier,
      linearUrl: remote.url,
      linearSeen: remoteUpdatedMs,
    });
    endPush(ctx.db, issue.id, rev, { ok: true });
    await pushLinks(ctx, api, { ...issue, linearId: remote.id });
    if (board.linear.comments) await pushComments(ctx, api, issue.id, remote.id);
  } catch (error) {
    endPush(ctx.db, issue.id, rev, { ok: false, note: String(error).slice(0, 300) });
    throw error;
  }
}
