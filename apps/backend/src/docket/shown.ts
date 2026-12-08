// What people see: a board, an issue whole, their boards with counts, and for admins the counts of boards they are not
// on (never a title, a name of a private board, or a comment).
import { REACTIONS, ESTIMATES, RUNNING, actorKey, isClosedType, type Tool } from '@agentlab/core/docket-model';
import { repoFolder } from '@agentlab/core/docket-repo';
import type { Board, Counts, Issue, IssueCard } from '@agentlab/core/docket';
import { and, eq, inArray } from 'drizzle-orm';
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
import {
  archivedBoards,
  labelsOf,
  otherBoards,
  projectsOf,
  statusesOf,
  statusLookup,
  viewsFor,
  type StatusOf,
} from '../features/boards/index.ts';
import { commentCounts, commentsOf } from './comments.ts';
import type { Ctx } from '../entry/docket/ctx.ts';
import { issuesWhere } from './db/rows.ts';
import { companions, grants, invites, issues, members } from './db/schema.ts';
import { actorName, historyOf } from './history.ts';
import { identifier } from './inbox.ts';
import {
  duplicatesOf,
  issueFor,
  linkRowsOf,
  linksOf,
  refView,
  relationsOf,
  subscribed,
  type LinkRow,
} from '../features/issues/index.ts';
import { mentionsOf } from '../features/mentions/docket/index.ts';
import {
  closed,
  resumeOf,
  runsOf,
  slotsAhead,
  startWhy,
  waitingOnAll,
  waitsOn,
  type RunRow,
} from '../features/runs/docket/index.ts';

export function countsOf(ctx: Ctx, board: BoardRow): Counts {
  const roles = new Map(statusesOf(ctx, board.id).map((s) => [s.id, s]));
  const live = issuesWhere(ctx.db, and(eq(issues.board, board.id), eq(issues.archived, false)));
  const runs = runsOf(ctx, live);
  const out: Counts = { open: 0, ready: 0, working: 0, review: 0, waiting: 0 };
  for (const i of live) {
    const s = roles.get(i.status);
    if (s && !isClosedType(s.type)) out.open++;
    if (s?.role === 'ready') out.ready++;
    if (s?.role === 'working') out.working++;
    if (s?.role === 'review') out.review++;
    const run = runs.get(i.id);
    if (i.start?.state === 'ask' || (run && RUNNING.includes(run.stage) && run.ask)) out.waiting++;
  }
  return out;
}

// What cards read besides their issue rows, read once for all of them.
interface Lookups {
  kids: Map<string, string[]>; // by parent: its children's statuses (not archived)
  blockers: Map<string, string[]>;
  runs: Map<string, RunRow>;
  links: Map<string, LinkRow[]>;
  comments: Map<string, number>;
  duplicates: Map<string, string>;
  names: Map<string, string>; // by assignee's actor key
  statusOf: StatusOf;
}

function lookups(ctx: Ctx, list: IssueRow[]): Lookups {
  const ids = list.map((i) => i.id);
  const kids = new Map<string, string[]>();
  const kidRows = ctx.db
    .select({ parent: issues.parent, status: issues.status })
    .from(issues)
    .where(and(inArray(issues.parent, ids), eq(issues.archived, false)))
    .all();
  for (const k of kidRows) {
    if (!k.parent) continue;
    const statuses = kids.get(k.parent) ?? [];
    statuses.push(k.status);
    kids.set(k.parent, statuses);
  }
  const names = new Map<string, string>();
  for (const i of list) {
    if (i.assignee && !names.has(actorKey(i.assignee))) names.set(actorKey(i.assignee), actorName(ctx, i.assignee));
  }
  return {
    kids,
    blockers: waitingOnAll(ctx, ids),
    runs: runsOf(ctx, list),
    links: linkRowsOf(ctx, ids),
    comments: commentCounts(ctx, ids),
    duplicates: duplicatesOf(ctx, ids),
    names,
    statusOf: statusLookup(ctx, [...new Set(list.map((i) => i.board))]),
  };
}

// One issue's card; a board passes `got`, the lookups of all its issues.
export function card(
  ctx: Ctx,
  issue: IssueRow,
  board: BoardRow,
  viewer: string,
  got: Lookups = lookups(ctx, [issue]),
): IssueCard {
  const kids = got.kids.get(issue.id) ?? [];
  const blockers = got.blockers.get(issue.id) ?? [];
  const run = got.runs.get(issue.id);
  const links = got.links.get(issue.id) ?? [];
  const prLink = links.find((l) => l.pr);
  const done = (status: string) => closed(ctx, { board: issue.board, status }, got.statusOf);
  const owner = issue.assignee?.kind === 'agent' ? issue.assignee.agent : (run?.agent ?? '');
  const ownerEmail =
    ctx
      .cluster()
      .agents.find((a) => a.id === owner)
      ?.owner.toLowerCase() ?? '';
  const ask =
    issue.start?.state === 'ask'
      ? {
          kind: 'start' as const,
          text: issue.start.about ? startWhy(ctx, issue.start.about) : issue.start.why,
          at: issue.start.at,
          to: ownerEmail,
          mergeAt: 0,
        }
      : run?.ask && RUNNING.includes(run.stage)
        ? { kind: run.ask.kind, text: run.ask.text, at: run.ask.at, to: ownerEmail, mergeAt: run.mergeAt }
        : null;
  const note =
    issue.start?.state === 'wip' || issue.start?.state === 'blocked'
      ? issue.start.why
      : run?.stage === 'merge_ok' && board.pipeline.merge === 'never'
        ? `Ready to merge: merge it on GitHub (${run.pr?.url ?? ''}).`
        : (run?.detail ?? '');
  const wait =
    issue.start?.state === 'wip'
      ? { why: 'slot' as const, until: 0, ahead: slotsAhead(ctx, issue) }
      : run && RUNNING.includes(run.stage)
        ? run.wait // a queued run's wait, or the usage limit holding a running run's chat
        : null;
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
    assigneeName: issue.assignee ? (got.names.get(actorKey(issue.assignee)) ?? '') : (issue.linearAssignee?.name ?? ''),
    linearAssignee: issue.assignee ? null : issue.linearAssignee,
    mine:
      issue.assignee?.kind === 'person'
        ? issue.assignee.email === viewer
        : issue.assignee?.kind === 'agent' && ownerOf(ctx, issue.assignee.agent) === viewer,
    estimate: issue.estimate,
    due: issue.due,
    parent: issue.parent,
    children: [kids.filter(done).length, kids.length],
    comments: got.comments.get(issue.id) ?? 0,
    blocked: blockers.length > 0,
    waitingOn: blockers,
    closed: done(issue.status),
    duplicateOf: got.duplicates.get(issue.id) ?? '',
    cycle: issue.cycle,
    milestone: issue.milestone,
    links: links.length,
    creator: issue.creator,
    stage: run?.stage ?? null,
    halt: run?.halt ? { state: run.halt.state, why: run.halt.why } : null,
    resume: resumeOf(run),
    ask,
    pr: run?.pr ?? (prLink?.pr ? { repo: prLink.pr.repo, number: prLink.pr.number, url: prLink.url } : null),
    note,
    wait,
    picked: run?.picked ?? '',
    ran: run?.updated ?? null,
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
      const p = ctx.people.person(m.email);
      return { email: m.email, handle: p?.handle ?? '', name: p?.name ?? m.email, role: m.role };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const CLOSED_DAYS = 14; // a board shows the issues closed in these last days; older ones are paged
export const CLOSED_PAGE = 50;

// When a closed issue was closed: when it came into its status, or Linear's last change of it when that was sooner
// (one pulled from Linear came into its status when it was pulled).
function closedAt(issue: IssueRow): number {
  const linear = issue.linearSeen || Number.NaN;
  return Number.isNaN(linear) ? issue.entered : Math.min(issue.entered, linear);
}

function closedIds(all: { id: string; type: string }[]): Set<string> {
  return new Set(all.filter((s) => isClosedType(s.type)).map((s) => s.id));
}

export async function boardView(ctx: Ctx, who: PersonWho, ref: string): Promise<Board> {
  ctx.people.syncPeople();
  const board = boardFor(ctx, who, ref, 'viewer');
  const role = roleOn(ctx, board, who.email) ?? 'viewer';
  const all = statusesOf(ctx, board.id);
  const shut = closedIds(all);
  const since = ctx.now() - CLOSED_DAYS * 86_400_000;
  const every = issuesWhere(ctx.db, and(eq(issues.board, board.id), eq(issues.archived, false))).sort(
    (a, b) => a.position - b.position,
  );
  const list = every.filter((i) => !shut.has(i.status) || closedAt(i) >= since);
  const older = every.length - list.length;
  const got = lookups(ctx, list);
  const team = memberList(ctx, board);
  const me = ctx.people.person(who.email);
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
  const repos = role === 'owner' ? ctx.companions.reposOf(agentsOf(ctx, who.email)) : []; // for its Repository setting
  const view: Omit<Board, 'version'> = {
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
    statuses: all.map((s) => ({ ...s, count: every.filter((i) => i.status === s.id).length })),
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
        ? ctx.people
            .emailsOf()
            .filter((email) => !team.some((m) => m.email === email))
            .map((email) => {
              const p = ctx.people.person(email);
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
            .map((i) => ({ email: i.email, by: ctx.people.displayName(i.by), at: i.at }))
        : [],
    grants: visibleGrants,
    assignable,
    companions: ctx.companions.companionsOf(agentsOf(ctx, who.email)),
    issues: list.map((i) => card(ctx, i, board, who.email, got)),
    closed: { since, older, next: older ? `${since}:` : '' },
    jobs: await troubles(ctx, new Set(list.map((i) => i.id))),
    me: { email: who.email, handle: me?.handle ?? '', name: me?.name ?? who.email, agents: agentsOf(ctx, who.email) },
    repos,
    repoFolder: repoFolder(board.pipeline.repo, repos),
    scale: [...ESTIMATES[board.estimates]],
    reactions: [...REACTIONS],
  };
  // `since` moves every call: left out, so the version only changes when the shown issues or anything else does
  const { closed: _moving, ...rest } = view;
  const version = Bun.hash(JSON.stringify([rest, older])).toString(36);
  return { ...view, version };
}

// One page of the board's closed issues closed before `before` ("<closed at>:<id>"; '' : the board's window start),
// newest first.
export function closedPage(ctx: Ctx, who: PersonWho, ref: string, before: string) {
  const board = boardFor(ctx, who, ref, 'viewer');
  const shut = closedIds(statusesOf(ctx, board.id));
  const [at, id] = before
    ? [Number(before.slice(0, before.indexOf(':'))), before.slice(before.indexOf(':') + 1)]
    : [ctx.now() - CLOSED_DAYS * 86_400_000, ''];
  const older = issuesWhere(
    ctx.db,
    and(eq(issues.board, board.id), eq(issues.archived, false), inArray(issues.status, [...shut])),
  )
    .map((issue) => ({ issue, at: closedAt(issue) }))
    .filter((c) => c.at < at || (c.at === at && c.issue.id < id))
    .sort((a, b) => b.at - a.at || (a.issue.id < b.issue.id ? 1 : a.issue.id > b.issue.id ? -1 : 0));
  const page = older.slice(0, CLOSED_PAGE);
  const got = lookups(
    ctx,
    page.map((c) => c.issue),
  );
  const last = page.at(-1);
  return {
    issues: page.map((c) => card(ctx, c.issue, board, who.email, got)),
    next: last && older.length > CLOSED_PAGE ? `${last.at}:${last.issue.id}` : '',
  };
}

export async function issueView(ctx: Ctx, who: PersonWho, ref: string): Promise<Issue> {
  const { issue, board } = issueFor(ctx, who, ref, 'read');
  const children = ctx.db
    .select({ id: issues.id, number: issues.number })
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
  ctx.people.syncPeople();
  const me = ctx.people.person(who.email);
  const boards = boardsOf(ctx, who.email).map(({ board, role }) => ({
    id: board.id,
    key: board.key,
    name: board.name,
    kind: board.kind,
    role,
    counts: countsOf(ctx, board),
    linear: board.linear.on,
    members: memberList(ctx, board).length,
  }));
  const others = who.admin
    ? otherBoards(ctx, who.email).map((b) => ({
        id: b.id,
        kind: b.kind,
        label: b.kind === 'private' ? `${ctx.people.displayName(b.owner)}’s private board` : `${b.key} ${b.name}`,
        counts: countsOf(ctx, b),
      }))
    : [];
  return {
    boards,
    archived: archivedBoards(ctx, who.email),
    others,
    me: { email: who.email, handle: me?.handle ?? '', name: me?.name ?? who.email },
  };
}

export function toolsView(
  ctx: Ctx,
  who: PersonWho,
  catalogue: { name: Tool; title: string; description: string; writes: boolean }[],
) {
  const mine = agentsOf(ctx, who.email);
  return { tools: catalogue, agents: ctx.companions.agentSets(mine), companions: ctx.companions.companionsOf(mine) };
}
