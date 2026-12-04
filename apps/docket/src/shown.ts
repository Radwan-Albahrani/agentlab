// What people see: a board, an issue whole, their boards with counts, and for admins the counts of boards they are not
// on (never a title, a name of a private board, or a comment).
import { REACTIONS, ESTIMATES, RUNNING, type Assignee, type Tool } from '@agentlab/docket';
import type { Board, Counts, Issue, IssueCard } from '@agentlab/contracts/docket';
import { and, eq } from 'drizzle-orm';
import {
  agentsOf,
  boardFor,
  boardsOf,
  ownerOf,
  roleOn,
  type BoardRow,
  type IssueRow,
  type PersonWho,
} from './access.ts';
import { labelsOf, otherBoards, projectsOf, statusById, statusesOf, viewsFor } from './boards.ts';
import { commentCount, commentsOf } from './comments.ts';
import { agentSets, companionsOf } from './companions.ts';
import type { Ctx } from './ctx.ts';
import { companions, grants, invites, issues, members } from './db/schema.ts';
import { actorName, historyOf } from './history.ts';
import { identifier } from './inbox.ts';
import { duplicateOf, issueFor, linkRows, linksOf, refView, relationsOf, subscribed } from './issues.ts';
import { mentionsOf } from './mentions.ts';
import { displayName, emailsOf, person, syncPeople } from './people.ts';
import { runOf, waitingOn, waitsOn } from './runs.ts';

export function countsOf(ctx: Ctx, board: BoardRow): Counts {
  const roles = new Map(statusesOf(ctx, board.id).map((s) => [s.id, s]));
  const live = ctx.db
    .select()
    .from(issues)
    .where(and(eq(issues.board, board.id), eq(issues.archived, false)))
    .all();
  const out: Counts = { open: 0, ready: 0, working: 0, review: 0, waiting: 0 };
  for (const i of live) {
    const s = roles.get(i.status);
    if (s && s.type !== 'completed' && s.type !== 'canceled') out.open++;
    if (s?.role === 'ready') out.ready++;
    if (s?.role === 'working') out.working++;
    if (s?.role === 'review') out.review++;
    const run = runOf(ctx, i);
    if (i.start?.state === 'ask' || (run && RUNNING.includes(run.stage) && run.ask)) out.waiting++;
  }
  return out;
}

function assigneeName(ctx: Ctx, a: Assignee | null): string {
  return a ? actorName(ctx, a) : '';
}

function done(ctx: Ctx, board: string, status: string): boolean {
  const s = statusById(ctx, board, status);
  return s?.type === 'completed' || s?.type === 'canceled';
}

export function card(ctx: Ctx, issue: IssueRow, board: BoardRow, viewer: string): IssueCard {
  const kids = ctx.db
    .select({ status: issues.status })
    .from(issues)
    .where(and(eq(issues.parent, issue.id), eq(issues.archived, false)))
    .all();
  const blockers = waitingOn(ctx, issue.id);
  const run = runOf(ctx, issue);
  const prLink = linkRows(ctx, issue.id).find((l) => l.pr);
  const owner = issue.assignee?.kind === 'agent' ? issue.assignee.agent : (run?.agent ?? '');
  const ownerEmail =
    ctx
      .cluster()
      .agents.find((a) => a.id === owner)
      ?.owner.toLowerCase() ?? '';
  const ask =
    issue.start?.state === 'ask'
      ? { kind: 'start' as const, text: issue.start.why, at: issue.start.at, to: ownerEmail, mergeAt: 0 }
      : run?.ask && RUNNING.includes(run.stage)
        ? { kind: run.ask.kind, text: run.ask.text, at: run.ask.at, to: ownerEmail, mergeAt: run.mergeAt }
        : null;
  const note =
    issue.start?.state === 'wip' || issue.start?.state === 'blocked'
      ? issue.start.why
      : run?.stage === 'merge_ok' && board.pipeline.merge === 'never'
        ? `Ready to merge: merge it on GitHub (${run.pr?.url ?? ''}).`
        : (run?.detail ?? '');
  return {
    id: issue.id,
    board: board.id,
    identifier: identifier(board, issue),
    number: issue.number,
    title: issue.title,
    status: issue.status,
    position: issue.position,
    priority: issue.priority,
    labels: issue.labels,
    project: issue.project,
    assignee: issue.assignee,
    assigneeName: issue.assignee ? assigneeName(ctx, issue.assignee) : (issue.linearAssignee?.name ?? ''),
    linearAssignee: issue.assignee ? null : issue.linearAssignee,
    mine:
      issue.assignee?.kind === 'person'
        ? issue.assignee.email === viewer
        : issue.assignee?.kind === 'agent' && ownerOf(ctx, issue.assignee.agent) === viewer,
    estimate: issue.estimate,
    due: issue.due,
    parent: issue.parent,
    children: [kids.filter((k) => done(ctx, issue.board, k.status)).length, kids.length],
    comments: commentCount(ctx, issue.id),
    blocked: blockers.length > 0,
    waitingOn: blockers,
    closed: done(ctx, issue.board, issue.status),
    duplicateOf: duplicateOf(ctx, issue.id),
    cycle: issue.cycle,
    milestone: issue.milestone,
    links: linkRows(ctx, issue.id).length,
    creator: issue.creator,
    stage: run?.stage ?? null,
    ask,
    pr: run?.pr ?? (prLink?.pr ? { repo: prLink.pr.repo, number: prLink.pr.number, url: prLink.url } : null),
    note,
    waitsOn: waitsOn(ctx, issue, run, viewer, board),
    linear: { key: issue.linearKey, url: issue.linearUrl, synced: issue.linearSync.state },
    archived: issue.archived,
    created: issue.created,
    updated: issue.updated,
    entered: issue.entered,
  };
}

// The calls about these issues that wait on another try or ran out of them, newest first.
async function troubles(ctx: Ctx, ids: Set<string>): Promise<Board['jobs']> {
  const found = [...(await ctx.jobs.list('retrying')), ...(await ctx.jobs.list('failed'))];
  return found
    .filter((j) => ids.has(j.issue))
    .sort((a, b) => b.view.createdAt - a.view.createdAt)
    .map((j) => ({ issue: j.issue, job: j.view }));
}

function memberList(ctx: Ctx, board: BoardRow) {
  const rows =
    board.kind === 'private'
      ? [{ email: board.owner, role: 'owner' as const }]
      : ctx.db
          .select({ email: members.email, role: members.role })
          .from(members)
          .where(eq(members.board, board.id))
          .all();
  return rows
    .map((m) => {
      const p = person(ctx, m.email);
      return { email: m.email, handle: p?.handle ?? '', name: p?.name ?? m.email, role: m.role };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function boardView(ctx: Ctx, who: PersonWho, ref: string): Promise<Board> {
  syncPeople(ctx);
  const board = boardFor(ctx, who, ref, 'viewer');
  const role = roleOn(ctx, board, who.email) ?? 'viewer';
  const list = ctx.db
    .select()
    .from(issues)
    .where(and(eq(issues.board, board.id), eq(issues.archived, false)))
    .all()
    .sort((a, b) => a.position - b.position);
  const all = statusesOf(ctx, board.id);
  const team = memberList(ctx, board);
  const me = person(ctx, who.email);
  const assignable: Board['assignable'] = [];
  for (const m of team) {
    assignable.push({ assignee: { kind: 'person', email: m.email }, name: m.name, handle: m.handle, owner: m.email });
    for (const agent of agentsOf(ctx, m.email)) {
      assignable.push({ assignee: { kind: 'agent', agent }, name: agent, handle: agent, owner: m.email });
      for (const c of ctx.db.select().from(companions).where(eq(companions.agent, agent)).all()) {
        assignable.push({
          assignee: { kind: 'agent', agent, companion: c.handle },
          name: `${c.name} (${agent})`,
          handle: c.handle,
          owner: m.email,
        });
      }
    }
  }
  const visibleGrants = ctx.db
    .select()
    .from(grants)
    .where(eq(grants.board, board.id))
    .all()
    .filter((g) => role === 'owner' || g.by === who.email)
    .map((g) => ({ agent: g.agent, owner: g.by, level: g.level }));
  return {
    board: {
      id: board.id,
      key: board.key,
      name: board.name,
      kind: board.kind,
      description: board.description,
      role,
      estimates: board.estimates,
      pipeline: {
        ...board.pipeline,
        agent: board.pipeline.agent ?? '',
        autoPickup: board.pipeline.autoPickup ?? false,
      },
      linear: {
        state: board.linear.on ? board.linear.state : 'off',
        team: board.linear.team,
        label: board.linear.label,
        comments: board.linear.comments,
        note: board.linear.note,
        at: board.linear.at,
        teams: role === 'owner' ? board.linear.teams : [],
        me: board.linear.me?.name ?? '',
        repair: board.linear.repair ?? { state: '', done: 0, total: 0, changed: 0, at: 0, note: '' },
      },
    },
    statuses: all.map((s) => ({ ...s, count: list.filter((i) => i.status === s.id).length })),
    labels: labelsOf(ctx, board.id),
    projects: projectsOf(ctx, board.id).map((p) => ({ id: p.id, name: p.name, repo: p.repo })),
    views: viewsFor(ctx, board.id, who.email).map((v) => ({
      id: v.id,
      name: v.name,
      shared: v.shared,
      filters: v.filters,
      group: v.group,
      sort: v.sort,
      layout: v.layout,
    })),
    members: team,
    people:
      role === 'owner' && board.kind === 'team'
        ? emailsOf(ctx)
            .filter((email) => !team.some((m) => m.email === email))
            .map((email) => {
              const p = person(ctx, email);
              return { email, handle: p?.handle ?? '', name: p?.name ?? email };
            })
        : [],
    invites:
      role === 'owner'
        ? ctx.db
            .select()
            .from(invites)
            .where(eq(invites.board, board.id))
            .all()
            .map((i) => ({ email: i.email, by: displayName(ctx, i.by), at: i.at }))
        : [],
    grants: visibleGrants,
    assignable,
    companions: companionsOf(ctx, agentsOf(ctx, who.email)),
    issues: list.map((i) => card(ctx, i, board, who.email)),
    jobs: await troubles(ctx, new Set(list.map((i) => i.id))),
    me: { email: who.email, handle: me?.handle ?? '', name: me?.name ?? who.email, agents: agentsOf(ctx, who.email) },
    scale: [...ESTIMATES[board.estimates]],
    reactions: [...REACTIONS],
  };
}

export async function issueView(ctx: Ctx, who: PersonWho, ref: string): Promise<Issue> {
  const { issue, board } = issueFor(ctx, who, ref, 'read');
  const children = ctx.db
    .select()
    .from(issues)
    .where(and(eq(issues.parent, issue.id), eq(issues.archived, false)))
    .all()
    .sort((a, b) => a.number - b.number)
    .map((k) => k.id);
  return {
    issue: {
      ...card(ctx, issue, board, who.email),
      body: issue.body,
      subscribed: subscribed(ctx, issue.id, who.email),
    },
    comments: commentsOf(ctx, issue.id, `person:${who.email}`),
    history: historyOf(ctx, issue.id),
    relations: relationsOf(ctx, issue.id),
    parentRef: issue.parent || issue.linearParent ? refView(ctx, issue.parent, issue.linearParent) : null,
    links: linksOf(ctx, issue.id),
    children,
    mentions: mentionsOf(ctx, issue.id),
    jobs: await ctx.jobs.ofIssue(issue.id),
  };
}

// A person's boards with their counts; admins also get every board they are not on, as counts only.
export function boardsView(ctx: Ctx, who: PersonWho) {
  syncPeople(ctx);
  const me = person(ctx, who.email);
  const boards = boardsOf(ctx, who.email).map(({ board, role }) => ({
    id: board.id,
    key: board.key,
    name: board.name,
    kind: board.kind,
    role,
    counts: countsOf(ctx, board),
    linear: board.linear.on,
  }));
  const others = who.admin
    ? otherBoards(ctx, who.email).map((b) => ({
        id: b.id,
        kind: b.kind,
        label: b.kind === 'private' ? `${displayName(ctx, b.owner)}’s private board` : `${b.key} ${b.name}`,
        counts: countsOf(ctx, b),
      }))
    : [];
  return { boards, others, me: { email: who.email, handle: me?.handle ?? '', name: me?.name ?? who.email } };
}

export function toolsView(
  ctx: Ctx,
  who: PersonWho,
  catalogue: { name: Tool; title: string; description: string; writes: boolean }[],
) {
  const mine = agentsOf(ctx, who.email);
  return { tools: catalogue, agents: agentSets(ctx, mine), companions: companionsOf(ctx, mine) };
}
