// A board's optional Linear sync: its owner pastes a key (kept 0600 in the service's secrets, never in a job) and picks
// a team (and a label); a scheduler pulls the team's changes every 30 s and each local change is pushed as its own job.
// When both sides changed an issue, the newer change wins and the issue's history says so. Off keeps the board as is.
// An import makes a new board from a team the same way, its first pull a job of its own.
import { writeSecret } from '@agentlab/files';
import { ROLE_TYPE, STATUS_ROLES, ESTIMATES, type BoardKind, type StatusRole, type StatusType } from '@agentlab/docket';
import { and, eq } from 'drizzle-orm';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { boardFor, findBoard, type BoardRow, type IssueRow, type PersonWho } from '../access.ts';
import { createBoard, LINEAR_OFF, setLinear, setStatuses, statusById, statusesOf } from '../boards.ts';
import { DocketError, type Ctx } from '../ctx.ts';
import { boards, comments, issues, type LinearSettings } from '../db/schema.ts';
import { actorName, log } from '../history.ts';
import { applyEdit, applyMove, createIssue } from '../issues.ts';
import { person } from '../people.ts';
import { insertComment, tellFollowers } from '../thread.ts';
import {
  linearTrouble,
  type IssueInput,
  type LinearApi,
  type LinearIssue,
  type LinearStateRow,
  type LinearTeam,
} from './api.ts';

const FIRST_PULL_DAYS = 90;
const FRESH_MS = 15 * 60_000; // a Linear comment older than this is history: nobody is told of it

export interface LinearDeps {
  secrets: string; // the service's secrets folder: linear/<board>.key
  api: (key: string) => LinearApi;
}

function keyPath(deps: LinearDeps, board: string): string {
  return join(deps.secrets, 'linear', `${board}.key`);
}

function keyOf(deps: LinearDeps, board: string): string {
  try {
    return readFileSync(keyPath(deps, board), 'utf8').trim();
  } catch {
    return '';
  }
}

function apiFor(deps: LinearDeps, board: BoardRow): LinearApi {
  const key = keyOf(deps, board.id);
  if (!key) throw new DocketError('No Linear key: paste one in the board’s settings.');
  return deps.api(key);
}

function fresh(ctx: Ctx, id: string): BoardRow {
  const b = ctx.db.select().from(boards).where(eq(boards.id, id)).get();
  if (!b) throw new DocketError('No such board.', 404);
  return b;
}

// The owner's key: checked against Linear (its teams listed), then kept; '' removes it and turns the sync off.
export async function setKey(ctx: Ctx, deps: LinearDeps, who: PersonWho, ref: string, key: string): Promise<string> {
  const board = boardFor(ctx, who, ref, 'owner');
  if (!key) {
    rmSync(keyPath(deps, board.id), { force: true });
    setLinear(ctx, board, LINEAR_OFF);
    await ctx.jobs.linearSchedule(board.id, false);
    return 'Linear key removed; the board stays as it is.';
  }
  let teams;
  try {
    teams = await deps.api(key).teams();
  } catch (error) {
    throw new DocketError(`Linear did not take that key: ${String(error).slice(0, 200)}`);
  }
  mkdirSync(join(deps.secrets, 'linear'), { recursive: true, mode: 0o700 });
  writeSecret(keyPath(deps, board.id), key);
  setLinear(ctx, board, {
    ...board.linear,
    state: board.linear.on ? board.linear.state : 'setup',
    teams: teams.map(({ id, key: teamKey, name }) => ({ id, key: teamKey, name })),
    note: '',
  });
  return teams.length ? 'Linear connected: pick a team.' : 'Linear connected, but the key sees no team.';
}

export async function setSettings(
  ctx: Ctx,
  deps: LinearDeps,
  who: PersonWho,
  ref: string,
  v: { on: boolean; team: string; label: string; comments: boolean },
): Promise<string> {
  const board = boardFor(ctx, who, ref, 'owner');
  if (!v.on) {
    setLinear(ctx, board, { ...board.linear, on: false, state: 'off' });
    await ctx.jobs.linearSchedule(board.id, false);
    return 'Linear sync is off; the board stays as it is.';
  }
  if (!keyOf(deps, board.id)) throw new DocketError('Paste a Linear key first.');
  const team = board.linear.teams.find((t) => t.id === v.team || t.key === v.team);
  if (!team) throw new DocketError('Pick one of the key’s teams.');
  const moved = team.id !== board.linear.team;
  setLinear(ctx, board, {
    ...board.linear,
    on: true,
    team: team.id,
    label: v.label.trim(),
    comments: v.comments,
    state: 'ok',
    note: '',
    ...(moved ? { cursor: '', at: 0 } : {}),
  });
  await ctx.jobs.linearSchedule(board.id, true);
  return `Syncing with ${team.name}.`;
}

// The teams a key not kept yet sees, with their issue counts; refused in plain words.
export async function teamsFor(deps: LinearDeps, key: string): Promise<LinearTeam[]> {
  let teams: LinearTeam[];
  try {
    teams = await deps.api(key).teams();
  } catch (error) {
    throw new DocketError(linearTrouble(error));
  }
  if (!teams.length) throw new DocketError('That key sees no Linear team. Make the key as a member of the team.');
  return teams;
}

// A board's key from the team's (ENG, else ENG2…), as people know the team by it.
function freeKey(ctx: Ctx, team: string): string {
  const base = /^[A-Z][A-Z0-9]{0,7}$/.test(team) ? team : 'LIN';
  for (let n = 1; ; n++) {
    const key = n === 1 ? base : `${base}${n}`;
    if (!findBoard(ctx, key)) return key;
  }
}

// A new board from a Linear team, made as the per-board settings would: the key kept, sync on, the team's workflow as
// its statuses. The first pull (the whole team) is a job, whose progress the importer follows.
export async function importBoard(
  ctx: Ctx,
  deps: LinearDeps,
  who: PersonWho,
  v: { key: string; team: string; kind: BoardKind; name: string },
): Promise<{ board: BoardRow; job: string }> {
  const team = (await teamsFor(deps, v.key)).find((t) => t.id === v.team || t.key === v.team);
  if (!team) throw new DocketError('That key does not see this team any more: pick another.');
  const board = createBoard(ctx, who, v.kind, freeKey(ctx, team.key), v.name);
  try {
    await setKey(ctx, deps, who, board.id, v.key);
    await setSettings(ctx, deps, who, board.id, { on: true, team: team.id, label: '', comments: true });
    await importStates(ctx, deps, who, board.id);
  } catch (error) {
    if (error instanceof DocketError) throw error;
    throw new DocketError(`Made ${board.key}, but ${linearTrouble(error)} Finish in its settings.`);
  }
  await ctx.jobs.linearSchedule(board.id, false); // the import's pull comes first; it starts the schedule when done
  const job = await ctx.jobs.linearImport(board.id, who.email);
  return { board: fresh(ctx, board.id), job };
}

// The import's pull; after it (or its last try) the sync's schedule carries on from where it ended.
export async function runImport(
  ctx: Ctx,
  deps: LinearDeps,
  boardId: string,
  last: boolean,
  progress: (done: number, total: number) => Promise<void>,
): Promise<number> {
  let ok = false;
  try {
    const n = await pull(ctx, deps, boardId, { all: true, progress });
    ok = true;
    return n;
  } catch (error) {
    throw new Error(linearTrouble(error), { cause: error });
  } finally {
    if ((ok || last) && fresh(ctx, boardId).linear.on) await ctx.jobs.linearSchedule(boardId, true);
  }
}

function typeOf(linear: string): StatusType {
  return linear === 'triage'
    ? 'backlog'
    : ((['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const).find((t) => t === linear) ?? 'backlog');
}

// The board's statuses become the team's workflow: each Linear state a status, each role on the first state of its
// type (review on the second started one; a Review status of its own when the team has only one).
export async function importStates(ctx: Ctx, deps: LinearDeps, who: PersonWho, ref: string): Promise<string> {
  const board = boardFor(ctx, who, ref, 'owner');
  if (!board.linear.team) throw new DocketError('Pick a Linear team first.');
  const { states } = await apiFor(deps, board).states(board.linear.team);
  const rows = [...states]
    .sort((a, b) => a.position - b.position)
    .map((s) => ({
      name: s.name,
      type: typeOf(s.type),
      color: /^#[0-9a-fA-F]{6}$/.test(s.color) ? s.color : '#bec2c8',
      role: null as StatusRole | null,
      linear: s.id,
    }));
  const taken = new Set<number>();
  for (const role of STATUS_ROLES) {
    const of = rows.map((r, n) => ({ r, n })).filter(({ r, n }) => r.type === ROLE_TYPE[role] && !taken.has(n));
    const pick = of[0];
    if (pick) {
      pick.r.role = role;
      taken.add(pick.n);
    } else {
      rows.push({
        name: role === 'review' ? 'Review' : role[0]?.toUpperCase() + role.slice(1),
        type: ROLE_TYPE[role],
        color: '#0f783c',
        role,
        linear: '',
      });
      taken.add(rows.length - 1);
    }
  }
  const current = statusesOf(ctx, board.id);
  setStatuses(
    ctx,
    who,
    board.id,
    rows.map((r) => ({ ...r, id: current.find((c) => c.linear && c.linear === r.linear)?.id })),
  );
  return 'Statuses now follow the Linear team’s workflow.';
}

function statusFor(ctx: Ctx, board: BoardRow, state: { id: string; type: string }): string {
  const all = statusesOf(ctx, board.id);
  return (
    (
      all.find((s) => s.linear === state.id) ??
      all.find((s) => s.type === typeOf(state.type) && s.role) ??
      all.find((s) => s.type === typeOf(state.type)) ??
      all[0]
    )?.id ?? ''
  );
}

function since(settings: LinearSettings, now: number, all: boolean): string {
  if (settings.cursor) return settings.cursor;
  return new Date(all ? 0 : now - FIRST_PULL_DAYS * 86_400_000).toISOString();
}

// One pull: every issue of the team (and label) Linear changed since the last one; the first takes the last 90 days,
// or the whole team when `all` (an import), saying how far it got to `progress`.
export async function pull(
  ctx: Ctx,
  deps: LinearDeps,
  boardId: string,
  opts: { all?: boolean; progress?: (done: number, total: number) => Promise<void> } = {},
): Promise<number> {
  const board = fresh(ctx, boardId);
  if (!board.linear.on || !board.linear.team) return 0;
  const api = apiFor(deps, board);
  let changed: LinearIssue[];
  try {
    changed = await api.issuesSince(
      board.linear.team,
      board.linear.label,
      since(board.linear, ctx.now(), opts.all === true),
    );
  } catch (error) {
    setLinear(ctx, board, { ...board.linear, state: 'error', note: String(error).slice(0, 300) });
    throw error;
  }
  let cursor = board.linear.cursor;
  let done = 0;
  await opts.progress?.(0, changed.length);
  for (const remote of changed.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))) {
    await take(ctx, board, remote);
    if (remote.updatedAt > cursor) cursor = remote.updatedAt;
    await opts.progress?.(++done, changed.length);
  }
  setLinear(ctx, fresh(ctx, board.id), {
    ...fresh(ctx, board.id).linear,
    cursor,
    at: ctx.now(),
    state: 'ok',
    note: '',
  });
  return changed.length;
}

async function take(ctx: Ctx, board: BoardRow, remote: LinearIssue): Promise<void> {
  const local = ctx.db
    .select()
    .from(issues)
    .where(and(eq(issues.board, board.id), eq(issues.linearId, remote.id)))
    .get();
  const scale: readonly number[] = ESTIMATES[board.estimates];
  const fields = {
    title: remote.title || '(untitled)',
    body: remote.description,
    priority: remote.priority,
    labels: remote.labels.filter((l) => l.toLowerCase() !== board.linear.label.toLowerCase()),
    estimate: remote.estimate !== null && scale.includes(remote.estimate) ? remote.estimate : null,
    due: remote.dueDate ?? '',
  };
  const status = statusFor(ctx, board, { id: remote.stateId, type: remote.stateType });
  const who = { kind: 'person' as const, email: board.owner, admin: false };
  let issue: IssueRow;
  if (!local) {
    if (remote.archived) return;
    issue = await createIssue(
      ctx,
      who,
      board,
      { ...fields, status },
      { creator: { kind: 'person', email: board.owner }, linearId: remote.id },
    );
    log(ctx, issue.id, 'synced', 'linear', '', remote.identifier, 'made from Linear');
  } else {
    issue = local;
    const theirs = Date.parse(remote.updatedAt);
    const ours = local.updated;
    const both =
      local.linearSync.state === 'pending' && local.linearSeen !== '' && theirs > Date.parse(local.linearSeen);
    if (both && ours > theirs) {
      log(
        ctx,
        issue.id,
        'conflict',
        'linear',
        '',
        '',
        'Linear and Docket both changed it; Docket’s change is newer and goes to Linear',
      );
    } else {
      if (both)
        log(
          ctx,
          issue.id,
          'conflict',
          'linear',
          '',
          '',
          'Linear and Docket both changed it; Linear’s change is newer and was kept',
        );
      issue = await applyEdit(ctx, who, issue, board, fields, 'linear', true);
      if (issue.status !== status && status)
        issue = await applyMove(ctx, who, issue, board, status, undefined, 'linear', true);
      if (remote.archived && !issue.archived) {
        ctx.db.update(issues).set({ archived: true }).where(eq(issues.id, issue.id)).run();
        log(ctx, issue.id, 'archived', 'linear');
      }
    }
  }
  ctx.db
    .update(issues)
    .set({
      linearKey: remote.identifier,
      linearUrl: remote.url,
      linearSeen: remote.updatedAt,
      ...(issue.linearSync.state === 'pending' ? {} : { linearSync: { state: 'ok' as const, note: '' } }),
    })
    .where(eq(issues.id, issue.id))
    .run();
  if (board.linear.comments) await takeComments(ctx, board, issue, remote);
}

async function takeComments(ctx: Ctx, board: BoardRow, issue: IssueRow, remote: LinearIssue): Promise<void> {
  for (const c of remote.comments) {
    const known = ctx.db.select({ id: comments.id }).from(comments).where(eq(comments.linearId, c.id)).get();
    if (known || !c.body.trim()) continue;
    const someone = c.userEmail ? person(ctx, c.userEmail) : undefined;
    const author = someone
      ? { kind: 'person' as const, email: someone.email }
      : { kind: 'linear' as const, id: c.userEmail || c.userName, name: c.userName };
    const created = Date.parse(c.createdAt) || ctx.now();
    const row = insertComment(ctx, issue, author, c.body, '', { created, linearId: c.id });
    if (ctx.now() - created < FRESH_MS) await tellFollowers(ctx, issue, board, row, new Set());
  }
}

function inputOf(
  ctx: Ctx,
  board: BoardRow,
  issue: IssueRow,
  states: LinearStateRow[],
  labelIds: Map<string, string>,
): IssueInput {
  const status = statusById(ctx, board.id, issue.status);
  const state =
    states.find((s) => s.id === status?.linear) ??
    [...states].sort((a, b) => a.position - b.position).find((s) => typeOf(s.type) === status?.type);
  const names = board.linear.label ? [...issue.labels, board.linear.label] : issue.labels;
  return {
    title: issue.title,
    description: issue.body,
    priority: issue.priority,
    estimate: issue.estimate,
    dueDate: issue.due || null,
    stateId: state?.id ?? '',
    labelIds: names.map((n) => labelIds.get(n.toLowerCase())).filter((x): x is string => x !== undefined),
  };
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
      const id = await api.createComment(remote, body);
      ctx.db.update(comments).set({ linearId: id, linearPending: '' }).where(eq(comments.id, c.id)).run();
    } else if (c.linearPending === 'delete') {
      await api.deleteComment(c.linearId);
      ctx.db.update(comments).set({ linearPending: '' }).where(eq(comments.id, c.id)).run();
    } else if (c.linearPending === 'update' && !c.deleted) {
      await api.updateComment(c.linearId, body);
      ctx.db.update(comments).set({ linearPending: '' }).where(eq(comments.id, c.id)).run();
    }
  }
}

// One push: the issue as it is now (made in Linear when it asked to be), then the comments Linear lacks.
export async function push(ctx: Ctx, deps: LinearDeps, boardId: string, issueId: string): Promise<void> {
  const board = fresh(ctx, boardId);
  const issue = ctx.db.select().from(issues).where(eq(issues.id, issueId)).get();
  if (!issue || !board.linear.on || !board.linear.team || (!issue.linearId && !issue.linearWanted)) return;
  const api = apiFor(deps, board);
  try {
    const { states, labels } = await api.states(board.linear.team);
    const labelIds = new Map(labels.map((l) => [l.name.toLowerCase(), l.id]));
    const input = inputOf(ctx, board, issue, states, labelIds);
    const remote = issue.linearId
      ? await api.updateIssue(issue.linearId, input)
      : await api.createIssue(board.linear.team, input);
    if (!issue.linearId) log(ctx, issue.id, 'synced', 'linear', '', remote.identifier, 'made in Linear');
    ctx.db
      .update(issues)
      .set({
        linearId: remote.id,
        linearKey: remote.identifier,
        linearUrl: remote.url,
        linearSeen: remote.updatedAt,
        linearSync: { state: 'ok', note: '' },
      })
      .where(eq(issues.id, issue.id))
      .run();
    if (board.linear.comments) await pushComments(ctx, api, issue.id, remote.id);
  } catch (error) {
    ctx.db
      .update(issues)
      .set({ linearSync: { state: 'error', note: String(error).slice(0, 300) } })
      .where(eq(issues.id, issue.id))
      .run();
    throw error;
  }
}

export function linearBoards(ctx: Ctx): string[] {
  return ctx.db
    .select({ id: boards.id, linear: boards.linear, archived: boards.archived })
    .from(boards)
    .all()
    .filter((b) => b.linear.on && !b.archived)
    .map((b) => b.id);
}
