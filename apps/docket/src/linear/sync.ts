// A board's optional Linear sync: its owner pastes a key (kept 0600 in the service's secrets, never in a job) and picks
// a team (and a label); a scheduler pulls the team's changes every 30 s and each local change is pushed as its own job.
// When both sides changed an issue, the newer change wins and the issue's history says so. Off keeps the board as is.
// An import makes a new board from a team the same way, its first pull a job of its own.
import { writeSecret } from '@agentlab/platform/files';
import {
  ROLE_TYPE,
  STATUS_ROLES,
  ESTIMATES,
  type Assignee,
  type BoardKind,
  type StatusRole,
  type StatusType,
} from '@agentlab/core/docket-model';
import { and, desc, eq, notLike, or } from 'drizzle-orm';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { boardFor, findBoard, ownerOf, roleOn, type BoardRow, type IssueRow, type PersonWho } from '../access.ts';
import {
  createBoard,
  LINEAR_OFF,
  newId,
  setLinear,
  setStatuses,
  statusById,
  statusesOf,
  type StatusRow,
} from '../boards.ts';
import { DocketError, type Ctx } from '../ctx.ts';
import {
  boards,
  comments,
  history,
  issues,
  links,
  projects,
  reactions,
  relations,
  type LinearPerson,
  type LinearRepair,
  type LinearSettings,
} from '../db/schema.ts';
import { actorName, log } from '../history.ts';
import { applyEdit, applyMove, createIssue, subscribe } from '../issues.ts';
import { person } from '../people.ts';
import { archived, assigned, isRunning, pushLinear, runOf, unblocked } from '../runs.ts';
import { authorKey, insertComment, tellFollowers, type CommentRow } from '../thread.ts';
import {
  linearTrouble,
  type IssueInput,
  type LinearApi,
  type LinearCommentRow,
  type LinearIssue,
  type LinearStateRow,
  type LinearTeam,
} from './api.ts';

const FIRST_PULL_DAYS = 90;
const OVERLAP_MS = 2 * 60_000;
const FRESH_MS = 15 * 60_000; // a Linear comment older than this is history: nobody is told of it
export const REPAIR_VERSION = 3; // a board whose last full re-sync is older gets one when the service starts
const SENDING = 'sending'; // the note of a push in flight (an issue pending with it has nothing newer waiting)

export interface LinearDeps {
  secrets: string; // the service's secrets folder: linear/<board>.key
  api: (key: string) => LinearApi;
  fetch?: typeof fetch; // Linear's file host and its upload addresses (global fetch when unset)
}

function keyPath(deps: LinearDeps, board: string): string {
  return join(deps.secrets, 'linear', `${board}.key`);
}

export function keyOf(deps: LinearDeps, board: string): string {
  try {
    return readFileSync(keyPath(deps, board), 'utf8').trim();
  } catch {
    return '';
  }
}

// A deleted board's Linear key, gone with it.
export function dropKey(deps: LinearDeps, board: string): void {
  rmSync(keyPath(deps, board), { force: true });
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
  let me: LinearPerson | null = null; // whose key it is in Linear (their name is their name here too)
  try {
    me = await deps.api(key).viewer();
  } catch {
    me = null; // asked again on the next sync
  }
  mkdirSync(join(deps.secrets, 'linear'), { recursive: true, mode: 0o700 });
  writeSecret(keyPath(deps, board.id), key);
  setLinear(ctx, board, {
    ...board.linear,
    state: board.linear.on ? board.linear.state : 'setup',
    teams: teams.map(({ id, key: teamKey, name }) => ({ id, key: teamKey, name })),
    note: '',
    by: who.email,
    me,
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
    setLinear(ctx, fresh(ctx, boardId), { ...fresh(ctx, boardId).linear, repaired: REPAIR_VERSION }); // all just read
    return n;
  } catch (error) {
    throw new Error(linearTrouble(error), { cause: error });
  } finally {
    if ((ok || last) && fresh(ctx, boardId).linear.on) await ctx.jobs.linearSchedule(boardId, true);
  }
}

// A Linear state's type as a status's: triage is backlog, a duplicate is canceled (closed: never open work).
export function typeOf(linear: string): StatusType {
  if (linear === 'triage') return 'backlog';
  if (linear === 'duplicate') return 'canceled';
  return (['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const).find((t) => t === linear) ?? 'backlog';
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
    const pick = rows.map((r, n) => ({ r, n })).find(({ r, n }) => r.type === ROLE_TYPE[role] && !taken.has(n));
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
  // two minutes back from the last change seen, for Linear's clock and late writes; taking one twice changes nothing
  if (settings.cursor) return new Date(Date.parse(settings.cursor) - OVERLAP_MS).toISOString();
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
  let taken = 0;
  await opts.progress?.(0, changed.length);
  const me = await meOf(ctx, api, board);
  const sorted = changed.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  for (const remote of sorted) {
    if (await take(ctx, board, remote, me, !opts.all)) taken++;
    if (remote.updatedAt > cursor) cursor = remote.updatedAt;
    await opts.progress?.(++done, changed.length);
  }
  for (const remote of sorted) await takeRelations(ctx, board, remote); // once every issue of the pull is here
  setLinear(ctx, fresh(ctx, board.id), {
    ...fresh(ctx, board.id).linear,
    cursor,
    at: ctx.now(),
    state: 'ok',
    note: '',
  });
  return taken;
}

function setRepair(ctx: Ctx, boardId: string, repair: LinearRepair): void {
  const board = fresh(ctx, boardId);
  setLinear(ctx, board, { ...board.linear, repair });
}

// A re-sync of every issue linked to Linear: each read again and taken as a pull takes it (status, assignee, links,
// relations, parent, comments, history), so taking it twice changes nothing and no issue is made twice. `progress`
// hears how far it got; the board shows it too ("Re-syncing 340 of 1,214").
export async function repair(
  ctx: Ctx,
  deps: LinearDeps,
  boardId: string,
  progress: (done: number, total: number) => Promise<void> = () => Promise.resolve(),
): Promise<{ total: number; changed: number }> {
  const board = fresh(ctx, boardId);
  if (!board.linear.on || !board.linear.team) return { total: 0, changed: 0 };
  const api = apiFor(deps, board);
  const ids = ctx.db
    .select({ linearId: issues.linearId })
    .from(issues)
    .where(eq(issues.board, board.id))
    .all()
    .map((i) => i.linearId)
    .filter(Boolean);
  // a synced board has every issue in Linear: the ones it lacks (made before this was so, or never pushed) go now
  const missing = ctx.db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.board, board.id), eq(issues.archived, false), eq(issues.linearId, '')))
    .all();
  for (const { id } of missing) {
    ctx.db
      .update(issues)
      .set({ linearSync: { state: 'pending', note: '' } })
      .where(eq(issues.id, id))
      .run();
    await ctx.jobs.linearPush(board.id, id);
  }
  const total = ids.length;
  const state = { state: 'running' as const, done: 0, total, changed: 0, at: ctx.now(), note: '' };
  setRepair(ctx, board.id, state);
  await progress(0, total);
  const facts = (id: string) => {
    const i = linkedIssue(ctx, board.id, id);
    const rels = ctx.db
      .select()
      .from(relations)
      .where(or(eq(relations.issue, i?.id ?? ''), eq(relations.to, i?.id ?? '')))
      .all();
    const ls = ctx.db
      .select()
      .from(links)
      .where(eq(links.issue, i?.id ?? ''))
      .all();
    return JSON.stringify([
      i?.status,
      i?.assignee,
      i?.linearAssignee,
      i?.parent,
      i?.linearParent,
      i?.project,
      i?.cycle,
      rels,
      ls,
    ]);
  };
  try {
    const me = await meOf(ctx, api, board);
    const BATCH = 50;
    for (let n = 0; n < ids.length; n += BATCH) {
      const batch = ids.slice(n, n + BATCH);
      const remotes = await api.issuesByIds(batch);
      const before = new Map(batch.map((id) => [id, facts(id)]));
      for (const remote of remotes) await take(ctx, fresh(ctx, board.id), remote, me);
      for (const remote of remotes) await takeRelations(ctx, fresh(ctx, board.id), remote);
      state.changed += batch.filter((id) => before.get(id) !== facts(id)).length;
      state.done = Math.min(total, n + batch.length);
      setRepair(ctx, board.id, state);
      await progress(state.done, total);
    }
  } catch (error) {
    setRepair(ctx, board.id, { ...state, state: 'error', note: linearTrouble(error) });
    throw error;
  }
  setRepair(ctx, board.id, { ...state, state: 'done', at: ctx.now() });
  const after = fresh(ctx, board.id);
  setLinear(ctx, after, { ...after.linear, repaired: REPAIR_VERSION });
  return { total, changed: state.changed };
}

// The key's own Linear user, asked once and kept: their issues are the key owner's on the board.
async function meOf(ctx: Ctx, api: LinearApi, board: BoardRow): Promise<LinearPerson> {
  const kept = board.linear.me;
  if (kept) return kept;
  const me = await api.viewer();
  setLinear(ctx, fresh(ctx, board.id), { ...fresh(ctx, board.id).linear, me });
  return me;
}

// Whose the key is on the board: who pasted it, else the board's owner.
function keyOwner(board: BoardRow): string {
  return board.linear.by ?? board.owner;
}

// Someone of Linear's as the board knows them: the key's user is its owner, a member by their email; anyone else
// stays Linear's (undefined).
function memberOf(ctx: Ctx, board: BoardRow, me: LinearPerson, id: string, email: string): string | undefined {
  if (id === me.id || (email && email === me.email)) return keyOwner(board);
  return email && roleOn(ctx, board, email) ? email : undefined;
}

// The board's project for Linear's: the one that follows it, else one of its name (it follows it from now), else new.
function projectFor(ctx: Ctx, board: BoardRow, remote: { id: string; name: string } | null): string {
  if (!remote) return '';
  const all = ctx.db.select().from(projects).where(eq(projects.board, board.id)).all();
  const found =
    all.find((p) => p.linear === remote.id) ??
    all.find((p) => !p.linear && p.name.toLowerCase() === remote.name.toLowerCase());
  if (found) {
    if (!found.linear) ctx.db.update(projects).set({ linear: remote.id }).where(eq(projects.id, found.id)).run();
    return found.id;
  }
  const id = newId();
  ctx.db
    .insert(projects)
    .values({ id, board: board.id, name: remote.name.slice(0, 80), linear: remote.id })
    .run();
  return id;
}

export function linkedIssue(ctx: Ctx, board: string, linearId: string): IssueRow | undefined {
  return ctx.db
    .select()
    .from(issues)
    .where(and(eq(issues.board, board), eq(issues.linearId, linearId)))
    .get();
}

// Whether it was taken: false for a version the pull's overlap brought back (a re-sync takes it again on purpose).
async function take(
  ctx: Ctx,
  board: BoardRow,
  remote: LinearIssue,
  me: LinearPerson,
  pulled = false,
): Promise<boolean> {
  const local = linkedIssue(ctx, board.id, remote.id);
  if (local?.linearSeen) {
    const theirs = Date.parse(remote.updatedAt);
    const seen = Date.parse(local.linearSeen);
    // a re-sync's batch was read a while ago: a version older than one already seen is stale, never taken
    if (pulled ? theirs <= seen : theirs < seen) return false;
  }
  const scale: readonly number[] = ESTIMATES[board.estimates];
  const fields = {
    title: remote.title || '(untitled)',
    body: remote.description,
    priority: remote.priority,
    labels: remote.labels.filter((l) => l.toLowerCase() !== board.linear.label.toLowerCase()),
    estimate: remote.estimate !== null && scale.includes(remote.estimate) ? remote.estimate : null,
    due: remote.dueDate ?? '',
    project: projectFor(ctx, board, remote.project),
  };
  const status = statusFor(ctx, board, { id: remote.stateId, type: remote.stateType });
  const who = { kind: 'person' as const, email: board.owner, admin: false };
  let issue: IssueRow;
  if (!local) {
    if (remote.archived) return true;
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
      if (issue.status !== status && status) issue = await takeMove(ctx, board, issue, remote, me, status);
    }
    // an archive in Linear holds whichever side's fields won
    if (remote.archived && !issue.archived) {
      ctx.db.update(issues).set({ archived: true }).where(eq(issues.id, issue.id)).run();
      log(ctx, issue.id, 'archived', 'linear');
      await archived(ctx, issue, who);
      issue = { ...issue, archived: true };
    }
  }
  const pending = issue.linearSync.state === 'pending';
  ctx.db
    .update(issues)
    .set({
      linearKey: remote.identifier,
      linearUrl: remote.url,
      linearSeen: remote.updatedAt,
      cycle: remote.cycle,
      milestone: remote.milestone,
      ...(pending ? {} : { linearSync: { state: 'ok' as const, note: '' } }),
    })
    .where(eq(issues.id, issue.id))
    .run();
  if (!pending)
    await takeAssignee(
      ctx,
      board,
      ctx.db.select().from(issues).where(eq(issues.id, issue.id)).get() ?? issue,
      remote,
      me,
    );
  takeLinks(ctx, issue, remote);
  takeHistory(ctx, issue, remote);
  for (const email of remote.subscribers) {
    const who = memberOf(ctx, board, me, '', email);
    if (who) subscribe(ctx, issue.id, who);
  }
  if (board.linear.comments) await takeComments(ctx, board, issue, remote, me);
  return true;
}

// Linear's state becomes the issue's status only when it changed after Docket's own last move: a pull or re-sync that
// read Linear before Docket's move reached it brings back the old state, and taking it would undo the move (and stop
// its run). Docket's own push still on its way echoes as the key's user, so that is never taken over it either. A
// state no person set (an integration, an automation) never moves an issue a run works on: Docket's status goes back.
async function takeMove(
  ctx: Ctx,
  board: BoardRow,
  issue: IssueRow,
  remote: LinearIssue,
  me: LinearPerson,
  status: string,
): Promise<IssueRow> {
  const change = remote.stateChange;
  if (Date.parse(change?.at ?? remote.updatedAt) <= ourLastMove(ctx, issue.id)) return issue;
  if (issue.linearSync.state === 'pending' && change?.person?.id === me.id) return issue;
  const email = change?.person ? memberOf(ctx, board, me, change.person.id, change.person.email) : undefined;
  if (!change?.person && isRunning(runOf(ctx, issue))) {
    const theirs = statusById(ctx, board.id, status)?.name ?? 'another status';
    const ours = statusById(ctx, board.id, issue.status)?.name ?? '';
    log(ctx, issue.id, 'conflict', 'linear', theirs, ours, 'Linear moved it on its own while its run works; it stays');
    await pushLinear(ctx, board, issue);
    return { ...issue, linearSync: { state: 'pending', note: '' } };
  }
  const who: PersonWho = { kind: 'person', email: email ?? board.owner, admin: false };
  return applyMove(ctx, who, issue, board, status, undefined, 'linear', true);
}

// When Docket itself last moved the issue (a person, an agent or its run), not counting moves taken from Linear.
function ourLastMove(ctx: Ctx, issue: string): number {
  const row = ctx.db
    .select({ at: history.at })
    .from(history)
    .where(and(eq(history.issue, issue), eq(history.kind, 'moved'), notLike(history.by, 'linear%')))
    .orderBy(desc(history.at))
    .get();
  return row?.at ?? 0;
}

// The assignee follows Linear's: a member (the key's user is its owner), else Linear's own person, shown read-only.
// An agent of the person Linear names keeps it: it works for them.
async function takeAssignee(
  ctx: Ctx,
  board: BoardRow,
  issue: IssueRow,
  remote: LinearIssue,
  me: LinearPerson,
): Promise<void> {
  const a = remote.assignee;
  const email = a ? memberOf(ctx, board, me, a.id, a.email) : undefined;
  const external = a && !email ? a : null;
  const now: Assignee | null = email ? { kind: 'person', email } : null;
  const kept = issue.assignee?.kind === 'agent' && email !== undefined && ownerOf(ctx, issue.assignee.agent) === email;
  const assignee = kept ? issue.assignee : now;
  const was = JSON.stringify(issue.assignee);
  if (JSON.stringify(assignee) !== was || JSON.stringify(external) !== JSON.stringify(issue.linearAssignee)) {
    ctx.db.update(issues).set({ assignee, linearAssignee: external }).where(eq(issues.id, issue.id)).run();
  }
  if (JSON.stringify(assignee) === was) return;
  log(
    ctx,
    issue.id,
    'edited',
    'linear',
    issue.assignee ? actorName(ctx, issue.assignee) : '',
    a?.name ?? '',
    'assignee',
  );
  if (email) subscribe(ctx, issue.id, email);
  // a run or a pending start reacts to it; otherwise a mirrored issue's new assignee is no news to send
  if (isRunning(runOf(ctx, issue)) || issue.start) {
    const after = ctx.db.select().from(issues).where(eq(issues.id, issue.id)).get();
    if (after) await assigned(ctx, issue, after, board, { kind: 'person', email: keyOwner(board), admin: false });
  }
}

// Linear's attachments are the issue's links (a GitHub one its PR); one Linear dropped goes here too.
function takeLinks(ctx: Ctx, issue: IssueRow, remote: LinearIssue): void {
  const rows = ctx.db.select().from(links).where(eq(links.issue, issue.id)).all();
  for (const a of remote.attachments) {
    const known = rows.find((l) => l.linearId === a.id) ?? rows.find((l) => !l.linearId && l.url === a.url);
    if (known) {
      if (known.title !== a.title || JSON.stringify(known.pr) !== JSON.stringify(a.pr) || !known.linearId) {
        ctx.db.update(links).set({ title: a.title, pr: a.pr, linearId: a.id }).where(eq(links.id, known.id)).run();
      }
      continue;
    }
    ctx.db
      .insert(links)
      .values({
        id: newId(),
        issue: issue.id,
        url: a.url,
        title: a.title,
        pr: a.pr,
        by: 'linear',
        at: ctx.now(),
        linearId: a.id,
      })
      .run();
  }
  const ids = new Set(remote.attachments.map((a) => a.id));
  for (const l of rows) {
    if (l.linearId && !l.gone && !ids.has(l.linearId)) ctx.db.delete(links).where(eq(links.id, l.id)).run();
  }
}

// Linear's history of the issue, each entry once, at the time it happened there.
function takeHistory(ctx: Ctx, issue: IssueRow, remote: LinearIssue): void {
  for (const h of remote.history) {
    const known = ctx.db.select({ id: history.id }).from(history).where(eq(history.linearId, h.id)).get();
    if (known) continue;
    ctx.db
      .insert(history)
      .values({
        issue: issue.id,
        at: Date.parse(h.at) || ctx.now(),
        kind: h.kind,
        by: h.by ? `linear:${h.by}` : 'linear',
        from: h.from.slice(0, 200),
        to: h.to.slice(0, 200),
        detail: h.detail.slice(0, 2000),
        linearId: h.id,
      })
      .run();
  }
}

// Linear's relations and parent, once every issue of the pull is on the board: an end only Linear has stays a
// read-only reference; one gone from Linear goes here.
export async function takeRelations(ctx: Ctx, board: BoardRow, remote: LinearIssue): Promise<void> {
  const issue = linkedIssue(ctx, board.id, remote.id);
  if (!issue) return;
  const parent = remote.parent ? linkedIssue(ctx, board.id, remote.parent.id) : undefined;
  const parentId = parent?.id ?? '';
  const linearParent = parent ? null : remote.parent;
  if (parentId !== issue.parent || JSON.stringify(linearParent) !== JSON.stringify(issue.linearParent)) {
    ctx.db.update(issues).set({ parent: parentId, linearParent }).where(eq(issues.id, issue.id)).run();
  }
  const rows = ctx.db
    .select()
    .from(relations)
    .where(or(eq(relations.issue, issue.id), eq(relations.to, issue.id)))
    .all();
  const seen = new Set<string>();
  for (const r of remote.relations) {
    const type = r.type === 'blocks' || r.type === 'duplicate' ? r.type : 'related';
    const from = linkedIssue(ctx, board.id, r.from.id)?.id ?? '';
    const to = linkedIssue(ctx, board.id, r.to.id)?.id ?? '';
    const ref = !from ? r.from : !to ? r.to : null;
    seen.add(r.id);
    const known =
      rows.find((x) => x.linearId === r.id) ??
      rows.find((x) => !x.linearId && x.issue === from && x.to === to && x.type === type);
    if (known) {
      if (!known.gone)
        ctx.db
          .update(relations)
          .set({ issue: from, to, ref, type, linearId: r.id })
          .where(eq(relations.id, known.id))
          .run();
      continue;
    }
    ctx.db.insert(relations).values({ id: newId(), issue: from, type, to, ref, linearId: r.id }).run();
  }
  for (const x of rows) {
    if (!x.linearId || x.gone || seen.has(x.linearId)) continue;
    ctx.db.delete(relations).where(eq(relations.id, x.id)).run();
    if (x.type === 'blocks' && x.to) await unblocked(ctx, x.to);
  }
  if (rows.some((x) => x.type === 'blocks' && x.to === issue.id)) await unblocked(ctx, issue.id);
}

const EMOJI: Record<string, string> = {
  '+1': '👍',
  thumbsup: '👍',
  '-1': '👎',
  thumbsdown: '👎',
  heart: '❤️',
  tada: '🎉',
  smile: '😄',
  confused: '😕',
  eyes: '👀',
  rocket: '🚀',
};

// Someone in Linear as Docket knows them: a member or person by email, else Linear's own person.
type AuthorOf = (
  name: string,
  email: string,
) => { kind: 'person'; email: string } | { kind: 'linear'; id: string; name: string };

async function takeComments(
  ctx: Ctx,
  board: BoardRow,
  issue: IssueRow,
  remote: LinearIssue,
  me: LinearPerson,
): Promise<void> {
  const authorOf: AuthorOf = (name, email) => {
    const member = memberOf(ctx, board, me, '', email);
    const someone = member ?? (email ? person(ctx, email)?.email : undefined);
    return someone ? { kind: 'person' as const, email: someone } : { kind: 'linear' as const, id: email || name, name };
  };
  const replied = new Set<string>(); // threads a reply from Linear just opened again here
  for (const c of [...remote.comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    let row = ctx.db.select().from(comments).where(eq(comments.linearId, c.id)).get();
    if (row?.author.kind === 'linear' && !row.linearPending && row.body !== c.body.trim() && c.body.trim()) {
      ctx.db.update(comments).set({ body: c.body.trim(), edited: ctx.now() }).where(eq(comments.id, row.id)).run();
    }
    if (!row && c.body.trim()) {
      const parent = c.parentId
        ? ctx.db.select().from(comments).where(eq(comments.linearId, c.parentId)).get()
        : undefined;
      const created = Date.parse(c.createdAt) || ctx.now();
      row = insertComment(
        ctx,
        issue,
        authorOf(c.userName, c.userEmail),
        c.body,
        parent?.issue === issue.id ? parent.id : '',
        {
          created,
          linearId: c.id,
        },
      );
      if (row.parent) replied.add(row.parent);
      if (ctx.now() - created < FRESH_MS) await tellFollowers(ctx, issue, board, row, new Set());
    }
    if (row) takeReactions(ctx, row.id, c.reactions, authorOf);
  }
  for (const c of remote.comments) {
    const row = c.parentId ? undefined : ctx.db.select().from(comments).where(eq(comments.linearId, c.id)).get();
    if (row) takeResolved(ctx, row, c, replied.has(row.id), authorOf);
  }
}

// A thread resolved or opened again in Linear follows here; one changed only here waits for its push.
function takeResolved(ctx: Ctx, row: CommentRow, c: LinearCommentRow, replied: boolean, authorOf: AuthorOf): void {
  const there = c.resolvedAt !== '';
  if (there === row.linearResolved && !replied) return;
  const a = authorOf(c.resolvedByName, c.resolvedByEmail);
  // someone only Linear has is shown by name
  const by = a.kind === 'person' ? authorKey(a) : a.id ? `linear:${a.name || a.id}` : 'linear';
  ctx.db
    .update(comments)
    .set(
      there
        ? { resolved: Date.parse(c.resolvedAt) || ctx.now(), resolvedBy: by, linearResolved: true }
        : { resolved: 0, resolvedBy: '', linearResolved: false },
    )
    .where(eq(comments.id, row.id))
    .run();
}

// Linear's reactions on a comment, the emoji Docket has; ones taken off in Linear go here too.
function takeReactions(
  ctx: Ctx,
  comment: string,
  remote: { emoji: string; name: string; email: string }[],
  authorOf: AuthorOf,
): void {
  const want = new Map<string, { emoji: string; who: string; name: string }>();
  for (const r of remote) {
    const emoji = EMOJI[r.emoji];
    if (!emoji) continue;
    const a = authorOf(r.name, r.email);
    const who = a.kind === 'person' ? `person:${a.email}` : `linear:${a.id}`;
    want.set(`${emoji} ${who}`, { emoji, who, name: a.kind === 'person' ? a.email : a.name });
  }
  const have = ctx.db.select().from(reactions).where(eq(reactions.comment, comment)).all();
  for (const [key, r] of want) {
    if (!have.some((h) => `${h.emoji} ${h.who}` === key))
      ctx.db
        .insert(reactions)
        .values({ comment, ...r })
        .run();
  }
  for (const h of have) {
    if (h.who.startsWith('linear:') && !want.has(`${h.emoji} ${h.who}`)) {
      ctx.db
        .delete(reactions)
        .where(and(eq(reactions.comment, comment), eq(reactions.emoji, h.emoji), eq(reactions.who, h.who)))
        .run();
    }
  }
}

// The Linear state a status is pushed as: the one it is linked to, else one of the same name, else the first of its
// exact Linear type (Backlog never lands in Triage), else the first that pulls back as its type.
export function linearStateOf(status: StatusRow, states: LinearStateRow[]): LinearStateRow | undefined {
  const ordered = [...states].sort((a, b) => a.position - b.position);
  const name = status.name.trim().toLowerCase();
  return (
    ordered.find((s) => s.id === status.linear) ??
    ordered.find((s) => s.name.trim().toLowerCase() === name && typeOf(s.type) === status.type) ??
    ordered.find((s) => s.type === status.type) ??
    ordered.find((s) => typeOf(s.type) === status.type)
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
  const parent = issue.parent ? ctx.db.select().from(issues).where(eq(issues.id, issue.parent)).get() : undefined;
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
    ...(issue.parent
      ? parent?.linearId
        ? { parentId: parent.linearId }
        : {}
      : { parentId: issue.linearParent?.id ?? null }),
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
  const ends = (id: string) =>
    id ? (ctx.db.select().from(issues).where(eq(issues.id, id)).get()?.linearId ?? '') : '';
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

// One push: the issue as it is now (made in Linear if it is not there yet), then the comments Linear lacks.
export async function push(ctx: Ctx, deps: LinearDeps, boardId: string, issueId: string): Promise<void> {
  const board = fresh(ctx, boardId);
  const issue = ctx.db.select().from(issues).where(eq(issues.id, issueId)).get();
  if (!issue || !board.linear.on || !board.linear.team) return;
  const api = apiFor(deps, board);
  // an edit during the push sets the note back to '', so this push cannot mark that edit as sent
  ctx.db
    .update(issues)
    .set({ linearSync: { state: 'pending', note: SENDING } })
    .where(eq(issues.id, issue.id))
    .run();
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
    const now = ctx.db.select({ sync: issues.linearSync }).from(issues).where(eq(issues.id, issue.id)).get();
    const edited = now?.sync.note !== SENDING;
    ctx.db
      .update(issues)
      .set({
        linearId: remote.id,
        linearKey: remote.identifier,
        linearUrl: remote.url,
        linearSeen: remote.updatedAt,
        ...(edited ? {} : { linearSync: { state: 'ok' as const, note: '' } }),
      })
      .where(eq(issues.id, issue.id))
      .run();
    await pushLinks(ctx, api, { ...issue, linearId: remote.id });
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

// The synced boards whose issues were never all re-read by this version's sync.
export function unrepaired(ctx: Ctx): string[] {
  return ctx.db
    .select()
    .from(boards)
    .all()
    .filter((b) => b.linear.on && !b.archived && (b.linear.repaired ?? 0) < REPAIR_VERSION)
    .map((b) => b.id);
}

export function linearBoards(ctx: Ctx): string[] {
  return ctx.db
    .select({ id: boards.id, linear: boards.linear, archived: boards.archived })
    .from(boards)
    .all()
    .filter((b) => b.linear.on && !b.archived)
    .map((b) => b.id);
}
