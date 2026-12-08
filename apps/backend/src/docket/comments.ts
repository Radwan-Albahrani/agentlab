// Comments as people and agents write them: @mentions resolved at write (a person on the board gets a notice, one not
// on a team board an invitation for its owners to accept; the writer's own companions run on the writer's agent),
// edits and deletes of one's own, and reactions.
import { REACTIONS, handlesIn, roleAtLeast, type Actor, type Stage } from '@agentlab/core/docket-model';
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import {
  actorOf,
  agentsOf,
  canRead,
  issueLevel,
  ownerOf,
  roleOn,
  whoKey,
  type AgentWho,
  type BoardRow,
  type IssueRow,
  type PersonWho,
  type Who,
} from './access.ts';
import { invite } from '../features/boards/index.ts';
import { DocketError, type Ctx } from '../entry/docket/ctx.ts';
import { comments, companions, reactions } from './db/schema.ts';
import { log, nameOf } from './history.ts';
import { addNotice } from './inbox.ts';
import { issueFor, subscribe } from '../features/issues/index.ts';
import { askCompanion } from '../features/mentions/docket/index.ts';
import { runOf } from '../features/runs/docket/index.ts';
import { authorKey, commentById, insertComment, tellFollowers, type CommentRow } from './thread.ts';

const MAX_ASKED = 3; // companions one comment may start
const STEERABLE: ReadonlySet<Stage> = new Set(['planning', 'working', 'reviewing', 'fixing']); // a chat of the run is at work

interface Asked {
  agent: string;
  companion: string; // '' : the agent itself
  name: string;
}

// A handle as the writer means it: one of their own companions, their agent ('agent' when they have one, or its id),
// or one of the cluster's people.
function resolve(ctx: Ctx, writer: string, handle: string): { asked?: Asked; person?: string } {
  const mine = agentsOf(ctx, writer);
  if (mine.length) {
    const companion = ctx.db
      .select()
      .from(companions)
      .where(and(inArray(companions.agent, mine), eq(companions.handle, handle)))
      .get();
    if (companion) return { asked: { agent: companion.agent, companion: companion.handle, name: companion.name } };
    if (handle === 'agent' && mine.length === 1)
      return { asked: { agent: mine[0] ?? '', companion: '', name: mine[0] ?? '' } };
  }
  const someone = ctx.people.byHandle(handle);
  if (someone) return { person: someone.email };
  if (mine.includes(handle)) return { asked: { agent: handle, companion: '', name: handle } };
  return {};
}

function agentWho(ctx: Ctx, agent: string): AgentWho {
  return { kind: 'agent', agent, owner: ownerOf(ctx, agent) ?? '' };
}

export async function comment(
  ctx: Ctx,
  who: Who,
  ref: string,
  body: string,
  parent = '',
  id?: string,
): Promise<{ comment: CommentRow; asked: string[] }> {
  const { issue, board } = issueFor(ctx, who, ref, 'read');
  const author: Actor = actorOf(who);
  // a retried send: the comment it already made, nothing told twice
  const sent = id ? commentById(ctx, id) : undefined;
  if (sent && sent.issue === issue.id && authorKey(sent.author) === authorKey(author))
    return { comment: sent, asked: [] };
  const handles = handlesIn(body);
  const asked: Asked[] = [];
  const people: string[] = [];
  for (const handle of handles) {
    if (who.kind === 'person') {
      const found = resolve(ctx, who.email, handle);
      if (found.asked && asked.length < MAX_ASKED) asked.push(found.asked);
      if (found.person) people.push(found.person);
    } else {
      const someone = ctx.people.byHandle(handle);
      if (someone) people.push(someone.email);
    }
  }
  for (const a of asked) {
    if (!issueLevel(ctx, agentWho(ctx, a.agent), issue, board)) {
      // the writer's own agent: they give it as much as their role allows, in one tap
      const role = who.kind === 'person' ? roleOn(ctx, board, who.email) : undefined;
      if (!role) {
        throw new DocketError(
          `${a.name} can’t see this board yet, and only people on it can give their agents access: ask one of its owners to add you.`,
          400,
        );
      }
      throw new DocketError(`${a.name} can’t see this board yet.`, 400, {
        kind: 'grant',
        board: board.id,
        key: board.key,
        agent: a.agent,
        name: a.name,
        level: roleAtLeast(role, 'member') ? 'work' : 'read',
      });
    }
  }
  const row = insertComment(ctx, issue, author, body, parent, { id });
  const root = row.parent || row.id;
  const told = new Set<string>();
  for (const email of new Set(people)) {
    if (who.kind === 'person' && email === who.email) continue;
    if (canRead(ctx, { kind: 'person', email, admin: false }, issue)) {
      subscribe(ctx, issue.id, email);
      await addNotice(ctx, { person: email, board, issue, kind: 'mention', by: author, comment: row.id });
      told.add(email);
    } else if (who.kind === 'person' && board.kind === 'team' && !roleOn(ctx, board, email)) {
      await invite(ctx, board, email, who.email);
    }
  }
  if (who.kind === 'person') {
    if (!asked.length && row.parent) {
      const last = ctx.mentions.lastAsked(issue.id, root, who.email);
      if (last && issueLevel(ctx, agentWho(ctx, last.agent), issue, board)) {
        asked.push({ agent: last.agent, companion: last.companion, name: last.companion || last.agent });
      }
    }
    for (const a of asked) {
      await askCompanion(ctx, {
        issue,
        board,
        comment: row,
        root,
        agent: a.agent,
        companion: a.companion,
        by: who.email,
      });
    }
    if (!asked.length) await steer(ctx, who.email, issue, row);
  }
  await tellFollowers(ctx, issue, board, row, told);
  await pushComment(ctx, board, issue, row);
  return { comment: row, asked: asked.map((a) => a.name) };
}

// The agent's owner's plain comment on an issue whose run has a chat at work reaches that chat, like a message in it.
async function steer(ctx: Ctx, email: string, issue: IssueRow, row: CommentRow): Promise<void> {
  const run = runOf(ctx, issue);
  if (!run || !STEERABLE.has(run.stage) || ownerOf(ctx, run.agent) !== email) return;
  const by = `person:${email}`;
  const request = ctx.runs.ask({ run: run.id, kind: 'steer', cause: 'person', by, payload: { comment: row.id } });
  await ctx.jobs.dispatch({
    call: 'steer',
    request: request.id,
    agent: run.agent,
    issue: issue.id,
    comment: row.id,
    input: { runId: run.id, text: row.body, by },
  });
}

async function pushComment(ctx: Ctx, board: BoardRow, issue: IssueRow, row: CommentRow): Promise<void> {
  // people's words go to Linear; an agent's or a companion's stay on Docket until its owner shares them
  const goes = row.author.kind === 'person' || row.shared;
  if (!goes || !board.linear.on || !board.linear.comments || !issue.linearId) return;
  await ctx.jobs.linearPush(board.id, issue.id);
}

// A change Linear has to take: the comment is there already (its edit or delete), or it goes with the next push.
function linearPending(row: CommentRow, change: 'update' | 'delete'): { linearPending?: 'update' | 'delete' } {
  return row.linearId ? { linearPending: change } : {};
}

// The agent's owner sends its (or its companion's) comment to Linear, naming who wrote it.
export async function shareComment(ctx: Ctx, who: PersonWho, id: string): Promise<IssueRow> {
  const { row, issue, board } = commentFor(ctx, who, id);
  if (row.author.kind !== 'agent' || ownerOf(ctx, row.author.agent) !== who.email) {
    throw new DocketError('Only the agent’s owner shares its comments.', 403);
  }
  if (!board.linear.on || !board.linear.comments || !issue.linearId) {
    throw new DocketError('This issue’s comments don’t go to Linear.');
  }
  if (row.shared) throw new DocketError('It is already in Linear.');
  ctx.db.update(comments).set({ shared: true }).where(eq(comments.id, id)).run();
  log(ctx, issue.id, 'shared', whoKey(who), '', '', row.body.slice(0, 200));
  await pushComment(ctx, board, issue, { ...row, shared: true });
  return issue;
}

function mine(who: Who, row: CommentRow): boolean {
  return authorKey(row.author) === whoKey(who);
}

function commentFor(ctx: Ctx, who: Who, id: string): { row: CommentRow; issue: IssueRow; board: BoardRow } {
  const row = commentById(ctx, id);
  if (!row || row.deleted) throw new DocketError('No such comment.', 404);
  const { issue, board } = issueFor(ctx, who, row.issue, 'read');
  return { row, issue, board };
}

export async function editComment(ctx: Ctx, who: Who, id: string, text: string): Promise<IssueRow> {
  const { row, issue, board } = commentFor(ctx, who, id);
  if (!mine(who, row)) throw new DocketError('You can edit only your own comments.', 403);
  const body = text.trim().slice(0, 20_000);
  if (!body) throw new DocketError('Write something first, or delete it.');
  if (body !== row.body) {
    ctx.db
      .update(comments)
      .set({ body, edited: ctx.now(), mentions: handlesIn(body), ...linearPending(row, 'update') })
      .where(eq(comments.id, id))
      .run();
    await pushComment(ctx, board, issue, row);
  }
  return issue;
}

export async function deleteComment(ctx: Ctx, who: Who, id: string): Promise<IssueRow> {
  const { row, issue, board } = commentFor(ctx, who, id);
  if (!mine(who, row)) throw new DocketError('You can delete only your own comments.', 403);
  ctx.db
    .update(comments)
    .set({ deleted: true, body: '', ...linearPending(row, 'delete') })
    .where(eq(comments.id, id))
    .run();
  log(ctx, issue.id, 'comment_deleted', whoKey(who));
  await pushComment(ctx, board, issue, row);
  return issue;
}

// Resolves or opens again the thread `id` is in; it folds to one line on the issue, as in Linear, and a thread Linear
// has follows there.
export async function resolveThread(
  ctx: Ctx,
  who: Who,
  id: string,
  resolved: boolean,
): Promise<{ row: CommentRow; issue: IssueRow }> {
  const { row, issue, board } = commentFor(ctx, who, id);
  const root = row.parent ? commentById(ctx, row.parent) : row;
  if (!root) throw new DocketError('No such thread.', 404);
  if (resolved !== root.resolved > 0) {
    ctx.db
      .update(comments)
      .set(resolved ? { resolved: ctx.now(), resolvedBy: whoKey(who) } : { resolved: 0, resolvedBy: '' })
      .where(eq(comments.id, root.id))
      .run();
    if (root.linearId && board.linear.on && board.linear.comments && issue.linearId) {
      await ctx.jobs.linearPush(board.id, issue.id);
    }
  }
  return { row: root, issue };
}

// Toggles `who`'s reaction (on: sets it as given).
export function react(ctx: Ctx, who: Who, id: string, emoji: string, on?: boolean): CommentRow {
  const known = (REACTIONS as readonly string[]).includes(emoji);
  const notOne = new DocketError(`An emoji is one of ${REACTIONS.join(' ')}.`);
  if (!known && who.kind === 'agent') throw notOne;
  const { row } = commentFor(ctx, who, id);
  // a person may also join a reaction Linear brought in
  const onIt = () =>
    ctx.db
      .select()
      .from(reactions)
      .where(and(eq(reactions.comment, id), eq(reactions.emoji, emoji)))
      .get() !== undefined;
  if (!known && !onIt()) throw notOne;
  const key = whoKey(who);
  const where = and(eq(reactions.comment, id), eq(reactions.emoji, emoji), eq(reactions.who, key));
  const has = ctx.db.select().from(reactions).where(where).get() !== undefined;
  const want = on ?? !has;
  if (want && !has)
    ctx.db
      .insert(reactions)
      .values({ comment: id, emoji, who: key, name: nameOf(ctx, key) })
      .run();
  if (!want && has) ctx.db.delete(reactions).where(where).run();
  return row;
}

// A comment's reactions by emoji, with whether `viewer` (an actor key) is among them.
export function reactionsOf(
  ctx: Ctx,
  comment: string,
  viewer = '',
): { emoji: string; people: string[]; mine: boolean }[] {
  const out = new Map<string, { people: string[]; mine: boolean }>();
  for (const r of ctx.db.select().from(reactions).where(eq(reactions.comment, comment)).all()) {
    const was = out.get(r.emoji) ?? { people: [], mine: false };
    const name = r.who.startsWith('linear:') ? r.name : nameOf(ctx, r.who); // someone only Linear knows
    out.set(r.emoji, { people: [...was.people, name], mine: was.mine || r.who === viewer });
  }
  return [...out].map(([emoji, r]) => ({ emoji, ...r }));
}

// An issue's comments as people see them: a deleted one stays (empty) while its thread has replies.
export function commentsOf(ctx: Ctx, issue: string, viewer = '') {
  const rows = ctx.db
    .select()
    .from(comments)
    .where(eq(comments.issue, issue))
    .orderBy(asc(comments.created), sql`rowid`) // comments made in the same millisecond keep their order
    .all();
  const threads = new Set(rows.filter((c) => !c.deleted).map((c) => c.parent));
  return rows
    .filter((c) => !c.deleted || threads.has(c.id))
    .map((c) => ({
      id: c.id,
      parent: c.parent,
      body: c.body,
      author: c.author,
      authorName: c.author.kind === 'linear' ? c.author.name : nameOf(ctx, authorKey(c.author)),
      created: c.created,
      edited: c.edited,
      deleted: c.deleted,
      reactions: reactionsOf(ctx, c.id, viewer),
      mentions: c.mentions,
      linear: c.linearId !== '',
      resolved: c.resolved,
      resolvedBy: c.resolvedBy ? nameOf(ctx, c.resolvedBy) : '',
    }));
}

export function commentCount(ctx: Ctx, issue: string): number {
  return commentCounts(ctx, [issue]).get(issue) ?? 0;
}

// commentCount for many issues at once, by issue id (only those with a comment).
export function commentCounts(ctx: Ctx, issueIds: string[]): Map<string, number> {
  const rows = ctx.db
    .select({ issue: comments.issue, n: count() })
    .from(comments)
    .where(and(inArray(comments.issue, issueIds), eq(comments.deleted, false)))
    .groupBy(comments.issue)
    .all();
  return new Map(rows.map((r) => [r.issue, r.n]));
}
