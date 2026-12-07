// A person's Docket inbox: mentions, replies on issues they follow, issues they follow done or canceled, issues
// assigned to them or their agents, asks from their agents' runs, invitations. Each new notice is also a `notify` job
// to the hub (counts and identifiers only).
import { and, desc, eq, gte, isNotNull, inArray, ne } from 'drizzle-orm';
import {
  NOTICES_SHOWN,
  NOTICES_SHOWN_DAYS,
  type docket,
  type Notice,
  type NoticeActor,
} from '@agentlab/contracts/docket';
import type { Output } from '@agentlab/contracts';
import type { BoardRow, IssueRow } from './access.ts';
import { agentsOf, canRead } from './access.ts';
import type { Ctx } from './ctx.ts';
import { boards, comments, issues, notices, runs, subscribers } from './db/schema.ts';
import { keyOf, nameOf } from './history.ts';
import { RUNNING, stuckQueued, type Actor } from '@agentlab/docket';

type Needs = Output<typeof docket.needs>;
const DAY_MS = 86_400_000;
const EXCERPT = 160; // characters of a comment a notice carries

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

// Who an actor key is, as a notice or an ask shows them.
export function actorOf(ctx: Ctx, key: string): NoticeActor {
  const name = nameOf(ctx, key);
  if (key.startsWith('agent:')) {
    const [agent = '', companion] = key.slice('agent:'.length).split('/');
    return { kind: 'agent', name, agent, companion: companion ? name : '' };
  }
  const person = key.startsWith('person:') || key.startsWith('linear:');
  return { kind: person ? 'person' : 'docket', name: key === 'pipeline' ? 'Docket' : name, agent: '', companion: '' };
}

// A comment's first words as plain text: Markdown marks, links and code blocks taken out, on one line.
export function excerptOf(body: string): string {
  const plain = body
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > EXCERPT ? `${plain.slice(0, EXCERPT - 1).trimEnd()}…` : plain;
}

function noticeView(ctx: Ctx, n: typeof notices.$inferSelect): Notice {
  const board = ctx.db.select().from(boards).where(eq(boards.id, n.board)).get();
  const issue = n.issue ? ctx.db.select().from(issues).where(eq(issues.id, n.issue)).get() : undefined;
  const said = n.comment ? ctx.db.select().from(comments).where(eq(comments.id, n.comment)).get() : undefined;
  return {
    id: n.id,
    issue: board && issue ? identifier(board, issue) : '',
    board: board?.key ?? '',
    title: issue?.title ?? board?.name ?? '',
    kind: n.kind,
    by: nameOf(ctx, n.by),
    actor: actorOf(ctx, n.by),
    comment: said && !said.deleted ? n.comment : '',
    excerpt: said && !said.deleted ? excerptOf(said.body) : '',
    canceled: n.canceled,
    at: n.at,
    read: n.read,
  };
}

export function inbox(ctx: Ctx, email: string, limit = 100) {
  const rows = ctx.db
    .select()
    .from(notices)
    .where(eq(notices.person, email))
    .orderBy(desc(notices.at), desc(notices.id))
    .limit(limit)
    .all();
  return { unread: unreadOf(ctx, email), items: rows.map((n) => noticeView(ctx, n)) };
}

// One of the person's notices read or unread again; false when it isn't theirs.
export function markNotice(ctx: Ctx, email: string, id: number, read: boolean): boolean {
  const where = and(eq(notices.person, email), eq(notices.id, id));
  return ctx.db.update(notices).set({ read }).where(where).run().changes > 0;
}

// One of the person's notices taken out of their inbox; false when it isn't theirs.
export function dismissNotice(ctx: Ctx, email: string, id: number): boolean {
  return (
    ctx.db
      .delete(notices)
      .where(and(eq(notices.person, email), eq(notices.id, id)))
      .run().changes > 0
  );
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
function stuckRuns(ctx: Ctx, agents?: string[]) {
  const now = ctx.now();
  return ctx.db
    .select({ issue: runs.issue, stage: runs.stage, wait: runs.wait, updated: runs.updated, agent: runs.agent })
    .from(runs)
    .where(eq(runs.stage, 'queued'))
    .all()
    .filter((r) => (!agents || agents.includes(r.agent)) && stuckQueued(r, now));
}

// An issue as a Needs-you row names it: identifier, board key and title ('' when it is gone).
function needIssue(ctx: Ctx, id: string): { issue: string; board: string; title: string } | undefined {
  const issue = ctx.db.select().from(issues).where(eq(issues.id, id)).get();
  const board = issue && ctx.db.select().from(boards).where(eq(boards.id, issue.board)).get();
  return issue && board ? { issue: identifier(board, issue), board: board.key, title: issue.title } : undefined;
}

// What their agents' issues ask of them: each running run's ask, and each start waiting for their OK.
function asksOf(ctx: Ctx, mine: string[]): Needs['asks'] {
  if (!mine.length) return [];
  const out: Needs['asks'] = [];
  const asking = ctx.db
    .select()
    .from(runs)
    .where(and(inArray(runs.agent, mine), isNotNull(runs.ask)))
    .all()
    .filter((r) => RUNNING.includes(r.stage));
  for (const r of asking) {
    const about = needIssue(ctx, r.issue);
    if (!about || !r.ask) continue;
    const by = actorOf(ctx, `agent:${r.agent}${r.companion ? `/${r.companion}` : ''}`);
    out.push({ ...about, kind: r.ask.kind, text: r.ask.text, by, pr: r.pr ?? null, at: r.ask.at });
  }
  const starts = ctx.db
    .select()
    .from(issues)
    .where(and(eq(issues.archived, false), isNotNull(issues.start)))
    .all();
  for (const i of starts) {
    const a = i.assignee;
    if (i.start?.state !== 'ask' || a?.kind !== 'agent' || !mine.includes(a.agent)) continue;
    const about = needIssue(ctx, i.id);
    if (!about) continue;
    const by = actorOf(ctx, `agent:${a.agent}${a.companion ? `/${a.companion}` : ''}`);
    out.push({ ...about, kind: 'start', text: i.start.why, by, pr: null, at: i.start.at });
  }
  return out.sort((x, y) => x.at - y.at);
}

// Home's Needs-you rows, one per thing: what their agents' issues ask of them, their newest notices (asks are rows of
// their own), failed calls to their agents, and their queued runs that are stuck.
export async function needs(ctx: Ctx, email: string): Promise<Omit<Needs, 'resumes'>> {
  const mine = agentsOf(ctx, email);
  const since = ctx.now() - NOTICES_SHOWN_DAYS * DAY_MS;
  const shown = ctx.db
    .select()
    .from(notices)
    .where(and(eq(notices.person, email), ne(notices.kind, 'ask'), gte(notices.at, since)))
    .orderBy(desc(notices.at), desc(notices.id))
    .limit(NOTICES_SHOWN)
    .all();
  const failed = mine.length ? await ctx.jobs.failedFor(mine) : [];
  return {
    asks: asksOf(ctx, mine),
    unread: unreadOf(ctx, email),
    notices: shown.map((n) => noticeView(ctx, n)),
    failed: failed.flatMap((j) => {
      const about = needIssue(ctx, j.issue);
      if (!about) return [];
      const reason = j.view.failedReason ?? 'It ran out of tries.';
      const at = j.view.finishedAt ?? j.view.createdAt;
      return [{ ...about, job: j.view.id, what: j.view.title, reason, agent: j.agent, at }];
    }),
    stuck: (mine.length ? stuckRuns(ctx, mine) : []).flatMap((r) => {
      const about = needIssue(ctx, r.issue);
      return about ? [{ ...about, agent: r.agent, at: r.updated }] : [];
    }),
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
  return Bun.hash([...Object.values(row), stuckRuns(ctx).length].join('|')).toString(36);
}
