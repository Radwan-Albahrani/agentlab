// What people see of boards: a board whole, their boards with counts, and for admins the counts of boards they are not
// on (never a title, a name of a private board, or a comment).
import { REACTIONS, ESTIMATES, RUNNING, isClosedType, type Tool } from '@agentlab/core/docket-model';
import { repoFolder } from '@agentlab/core/docket-repo';
import type { Board, Counts } from '@agentlab/core/docket';
import type { Ctx } from '@/entry/docket/ctx.ts';
import {
  agentsOf,
  archivedBoards,
  boardFor,
  otherBoards,
  type BoardRow,
  type PersonWho,
} from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/types.ts';
import { card, lookups } from './view.ts';

export function countsOf(ctx: Ctx, board: BoardRow): Counts {
  const roles = new Map(ctx.boards.statuses(board.id).map((s) => [s.id, s]));
  const live = ctx.issues.live(board.id);
  const runs = ctx.above.runsOf(ctx, live);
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
    board.kind === 'private' ? [{ email: board.owner, role: 'owner' as const }] : ctx.boards.members(board.id);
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
  const role = ctx.boards.roleOn(board, who.email) ?? 'viewer';
  const all = ctx.boards.statuses(board.id);
  const shut = closedIds(all);
  const since = ctx.now() - CLOSED_DAYS * 86_400_000;
  const every = ctx.issues.live(board.id).sort((a, b) => a.position - b.position);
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
      for (const c of ctx.companions.companionsOf([agent])) {
        assignable.push({
          assignee: { kind: 'agent', agent, companion: c.handle },
          name: `${c.name} (${agent})`,
          handle: c.handle,
          owner: m.email,
        });
      }
    }
  }
  const visibleGrants = ctx.boards
    .grants(board.id)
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
    labels: ctx.boards.labels(board.id),
    projects: ctx.boards.projects(board.id).map((p) => ({ id: p.id, name: p.name, repo: p.repo })),
    views: ctx.boards.views(board.id, who.email).map((v) => ({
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
        ? ctx.boards.invites(board.id).map((i) => ({ email: i.email, by: ctx.people.displayName(i.by), at: i.at }))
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
  const shut = closedIds(ctx.boards.statuses(board.id));
  const [at, id] = before
    ? [Number(before.slice(0, before.indexOf(':'))), before.slice(before.indexOf(':') + 1)]
    : [ctx.now() - CLOSED_DAYS * 86_400_000, ''];
  const older = ctx.issues
    .liveIn(board.id, [...shut])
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

// A person's boards with their counts; admins also get every board they are not on, as counts only.
export function boardsView(ctx: Ctx, who: PersonWho) {
  ctx.people.syncPeople();
  const me = ctx.people.person(who.email);
  const boards = ctx.boards.boardsOf(who.email).map(({ board, role }) => ({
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
