// A person's Docket inbox: mentions, replies on issues they follow, issues they follow done or canceled, issues
// assigned to them or their agents, asks from their agents' runs, invitations. Each new notice is also a `notify` job
// to the hub (counts and identifiers only).
import { and, desc, eq, isNotNull, inArray } from 'drizzle-orm';
import type { BoardRow, IssueRow } from './access.ts';
import { agentsOf, canRead } from './access.ts';
import type { Ctx } from './ctx.ts';
import { boards, issues, notices, runs, subscribers } from './db/schema.ts';
import { keyOf, nameOf } from './history.ts';
import { RUNNING, stuckQueued, type Actor } from '@agentlab/docket';

export type NoticeKind = 'mention' | 'reply' | 'assigned' | 'ask' | 'invite' | 'status';

// An issue's key: Linear's (ENG-5514) when it is synced, else the board's key and its number (ENG-73). Both find it.
export function identifier(board: BoardRow | { key: string }, issue: { number: number; linearKey?: string }): string {
  return issue.linearKey || `${board.key}-${issue.number}`;
}

export function unreadOf(ctx: Ctx, email: string): number {
  return ctx.db
    .select({ id: notices.id })
    .from(notices)
    .where(and(eq(notices.person, email), eq(notices.read, false)))
    .all().length;
}

// A notice for `person`, unless they did it themselves; the hub hears of it through a notify job.
export async function addNotice(
  ctx: Ctx,
  n: {
    person: string;
    board: BoardRow;
    issue: IssueRow | null;
    kind: NoticeKind;
    by: Actor | string;
    comment?: string;
    canceled?: boolean;
  },
): Promise<void> {
  const by = keyOf(n.by);
  if (by === `person:${n.person}`) return;
  const row = ctx.db
    .insert(notices)
    .values({
      person: n.person,
      board: n.board.id,
      issue: n.issue?.id ?? '',
      kind: n.kind,
      comment: n.comment ?? '',
      canceled: n.canceled ?? false,
      by,
      at: ctx.now(),
    })
    .returning({ id: notices.id })
    .get();
  await ctx.jobs.notify({
    person: n.person,
    kind: n.kind,
    issue: n.issue ? identifier(n.board, n.issue) : '',
    board: n.board.key,
    notice: row.id,
  });
}

export function followers(ctx: Ctx, issue: string): string[] {
  return ctx.db
    .select()
    .from(subscribers)
    .where(and(eq(subscribers.issue, issue), eq(subscribers.on, true)))
    .all()
    .map((s) => s.email);
}

// An issue moved into a done or canceled status (not from another of the same type): a status notice for each follower
// who can still read it, never whoever moved it.
export async function tellClosed(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  from: { type: string } | undefined,
  to: { type: string },
  by: string,
): Promise<void> {
  if ((to.type !== 'completed' && to.type !== 'canceled') || from?.type === to.type) return;
  for (const email of followers(ctx, issue.id)) {
    if (!canRead(ctx, { kind: 'person', email, admin: false }, issue)) continue;
    await addNotice(ctx, { person: email, board, issue, kind: 'status', by, canceled: to.type === 'canceled' });
  }
}

export function inbox(ctx: Ctx, email: string, limit = 100) {
  const rows = ctx.db
    .select()
    .from(notices)
    .where(eq(notices.person, email))
    .orderBy(desc(notices.at), desc(notices.id))
    .limit(limit)
    .all();
  const items = rows.map((n) => {
    const board = ctx.db.select().from(boards).where(eq(boards.id, n.board)).get();
    const issue = n.issue ? ctx.db.select().from(issues).where(eq(issues.id, n.issue)).get() : undefined;
    return {
      id: n.id,
      issue: board && issue ? identifier(board, issue) : '',
      board: board?.key ?? '',
      kind: n.kind,
      by: nameOf(ctx, n.by),
      comment: n.comment,
      canceled: n.canceled,
      at: n.at,
      read: n.read,
    };
  });
  return { unread: unreadOf(ctx, email), items };
}

export function readInbox(ctx: Ctx, email: string, issue?: string): number {
  const where = issue
    ? and(eq(notices.person, email), eq(notices.read, false), eq(notices.issue, issue))
    : and(eq(notices.person, email), eq(notices.read, false));
  const unread = ctx.db.select({ id: notices.id }).from(notices).where(where).all().length;
  ctx.db.update(notices).set({ read: true }).where(where).run();
  return unread;
}

// The queued runs (of these agents; all of them when none are named) that nothing holds any more: stuck.
function stuckRuns(ctx: Ctx, agents?: string[]): number {
  const now = ctx.now();
  return ctx.db
    .select({ stage: runs.stage, wait: runs.wait, updated: runs.updated, agent: runs.agent })
    .from(runs)
    .where(eq(runs.stage, 'queued'))
    .all()
    .filter((r) => (!agents || agents.includes(r.agent)) && stuckQueued(r, now)).length;
}

// Home's Needs-you numbers: runs of their agents that wait on them, unread notices (and the newest), failed calls to
// their agents, and their queued runs that are stuck.
export async function needs(ctx: Ctx, email: string) {
  const mine = agentsOf(ctx, email);
  const asking = mine.length
    ? ctx.db
        .select({ id: runs.id, stage: runs.stage })
        .from(runs)
        .where(and(inArray(runs.agent, mine), isNotNull(runs.ask)))
        .all()
        .filter((r) => RUNNING.includes(r.stage)).length
    : 0;
  const starts = ctx.db
    .select({ start: issues.start, assignee: issues.assignee })
    .from(issues)
    .where(and(eq(issues.archived, false), isNotNull(issues.start)))
    .all()
    .filter((i) => i.start?.state === 'ask' && i.assignee?.kind === 'agent' && mine.includes(i.assignee.agent)).length;
  const waiting = asking + starts;
  const newest = ctx.db
    .select({ at: notices.at })
    .from(notices)
    .where(and(eq(notices.person, email), eq(notices.read, false)))
    .orderBy(desc(notices.at))
    .limit(1)
    .get();
  return {
    waiting,
    unread: unreadOf(ctx, email),
    unreadAt: newest?.at ?? null,
    failed: mine.length ? await ctx.jobs.failedFor(mine) : 0,
    stuck: mine.length ? stuckRuns(ctx, mine) : 0,
    version: version(ctx),
  };
}

// What Docket's pages show, as one statement: the issues' fields people see, counts and newest times of the rest. Sync
// stamps (Linear's last pull, an issue's last seen) are left out, so a sync that changed nothing changes nothing here.
const SHOWN = `select
  (select group_concat(json_array(id, title, status, position, priority, labels, project, estimate, due, parent,
    assignee, run, start, archived, updated, linearAssignee, cycle, milestone)) from issues) as issues,
  (select json_array(count(*), max(created), max(edited), sum(deleted)) from comments) as comments,
  (select json_array(count(*), max(updated)) from runs) as runs,
  (select json_array(count(*), sum(read)) from notices) as notices,
  (select group_concat(json_array(id, name, kind, description, pipeline, archived)) from boards) as boards,
  (select group_concat(json_array(id, name, type, color, position, role)) from statuses) as statuses,
  (select json_array(count(*), sum(gone)) from relations) as relations,
  (select json_array(count(*), sum(gone)) from links) as links,
  (select json_array((select count(*) from labels), (select count(*) from views), (select count(*) from members),
    (select count(*) from reactions), (select count(*) from invites), (select count(*) from grants))) as rest`;

// Changes whenever what Docket shows does (a hash of SHOWN; about 3 ms for a thousand issues), and when a queued run
// turns stuck with time alone.
export function version(ctx: Ctx): string {
  const row = ctx.db.$client.query(SHOWN).get() as Record<string, string | null>;
  return Bun.hash([...Object.values(row), stuckRuns(ctx)].join('|')).toString(36);
}
