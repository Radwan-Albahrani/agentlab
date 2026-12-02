// Comments as people and agents write them: @mentions resolved at write (a person on the board gets a notice, one not
// on a team board an invitation for its owners to accept; the writer's own companions run on the writer's agent),
// edits and deletes of one's own, and reactions.
import { REACTIONS, handlesIn, type Actor } from '@agentlab/docket';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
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
  type Who,
} from './access.ts';
import { invite } from './boards.ts';
import { DocketError, type Ctx } from './ctx.ts';
import { comments, companions, reactions } from './db/schema.ts';
import { log, nameOf } from './history.ts';
import { addNotice } from './inbox.ts';
import { issueFor, subscribe } from './issues.ts';
import { askCompanion, lastAskedIn } from './mentions.ts';
import { byHandle } from './people.ts';
import { authorKey, commentById, insertComment, tellFollowers, type CommentRow } from './thread.ts';

const MAX_ASKED = 3; // companions one comment may start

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
  const someone = byHandle(ctx, handle);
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
  const handles = handlesIn(body);
  const asked: Asked[] = [];
  const people: string[] = [];
  for (const handle of handles) {
    if (who.kind === 'person') {
      const found = resolve(ctx, who.email, handle);
      if (found.asked && asked.length < MAX_ASKED) asked.push(found.asked);
      if (found.person) people.push(found.person);
    } else {
      const someone = byHandle(ctx, handle);
      if (someone) people.push(someone.email);
    }
  }
  for (const a of asked) {
    if (!issueLevel(ctx, agentWho(ctx, a.agent), issue, board)) {
      throw new DocketError(
        `${a.agent} can’t read this board: grant your agent ${board.key} first, then ask @${a.companion || a.agent}.`,
      );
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
      const last = lastAskedIn(ctx, issue.id, root, who.email);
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
  }
  await tellFollowers(ctx, issue, board, row, told);
  await pushComment(ctx, board, issue, row);
  return { comment: row, asked: asked.map((a) => a.name) };
}

async function pushComment(ctx: Ctx, board: BoardRow, issue: IssueRow, row: CommentRow): Promise<void> {
  // people's words go to Linear; an agent's or a companion's stay on Docket
  if (row.author.kind !== 'person' || !board.linear.on || !board.linear.comments || !issue.linearId) return;
  await ctx.jobs.linearPush(board.id, issue.id);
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
      .set({ body, edited: ctx.now(), mentions: handlesIn(body) })
      .where(eq(comments.id, id))
      .run();
    await pushComment(ctx, board, issue, row);
  }
  return issue;
}

export async function deleteComment(ctx: Ctx, who: Who, id: string): Promise<IssueRow> {
  const { row, issue, board } = commentFor(ctx, who, id);
  if (!mine(who, row)) throw new DocketError('You can delete only your own comments.', 403);
  ctx.db.update(comments).set({ deleted: true, body: '' }).where(eq(comments.id, id)).run();
  log(ctx, issue.id, 'comment_deleted', whoKey(who));
  await pushComment(ctx, board, issue, row);
  return issue;
}

// Toggles `who`'s reaction (on: sets it as given).
export function react(ctx: Ctx, who: Who, id: string, emoji: string, on?: boolean): CommentRow {
  if (who.kind === 'agent' && !(REACTIONS as readonly string[]).includes(emoji)) {
    throw new DocketError(`An emoji is one of ${REACTIONS.join(' ')}.`);
  }
  const { row } = commentFor(ctx, who, id);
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

export function reactionsOf(ctx: Ctx, comment: string): { emoji: string; people: string[] }[] {
  const out = new Map<string, string[]>();
  for (const r of ctx.db.select().from(reactions).where(eq(reactions.comment, comment)).all()) {
    out.set(r.emoji, [...(out.get(r.emoji) ?? []), nameOf(ctx, r.who)]);
  }
  return [...out].map(([emoji, people]) => ({ emoji, people }));
}

// An issue's comments as people see them: a deleted one stays (empty) while its thread has replies.
export function commentsOf(ctx: Ctx, issue: string) {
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
      reactions: reactionsOf(ctx, c.id),
      mentions: c.mentions,
      linear: c.linearId !== '',
    }));
}

export function commentCount(ctx: Ctx, issue: string): number {
  return ctx.db
    .select({ id: comments.id })
    .from(comments)
    .where(and(eq(comments.issue, issue), eq(comments.deleted, false)))
    .all().length;
}
