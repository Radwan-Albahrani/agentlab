// A board's connection to Linear: its key, its settings, its import and the statuses it takes from the team.
import { writeSecret } from '@agentlab/platform/files';
import { ROLE_TYPE, STATUS_ROLES, type BoardKind, type StatusRole } from '@agentlab/core/docket-model';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { boardFor, findBoard, type BoardRow, type PersonWho } from '../../../docket/access.ts';
import { DocketError, type Ctx } from '../../../entry/docket/ctx.ts';
import type { LinearPerson } from '../../../docket/db/schema.ts';
import { createBoard, setStatuses, statusesOf } from '../../boards/index.ts';
import type { LinearTeam } from '../linear.client.ts';
import { linearTrouble } from './linear-parse.ts';
import { pull } from './pull.ts';
import { LINEAR_OFF, saveSettings } from '../../../docket/db/linear.ts';
import { REPAIR_VERSION } from './store.ts';
import { apiFor, fresh, keyOf, keyPath, type LinearDeps } from './deps.ts';
import { typeOf } from './states.ts';

// The owner's key: checked against Linear (its teams listed), then kept; '' removes it and turns the sync off.
export async function setKey(ctx: Ctx, deps: LinearDeps, who: PersonWho, ref: string, key: string): Promise<string> {
  const board = boardFor(ctx, who, ref, 'owner');
  if (!key) {
    rmSync(keyPath(deps, board.id), { force: true });
    saveSettings(ctx.db, board.id, LINEAR_OFF);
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
  saveSettings(ctx.db, board.id, {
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
    saveSettings(ctx.db, board.id, { ...board.linear, on: false, state: 'off' });
    await ctx.jobs.linearSchedule(board.id, false);
    return 'Linear sync is off; the board stays as it is.';
  }
  if (!keyOf(deps, board.id)) throw new DocketError('Paste a Linear key first.');
  const team = board.linear.teams.find((t) => t.id === v.team || t.key === v.team);
  if (!team) throw new DocketError('Pick one of the key’s teams.');
  const moved = team.id !== board.linear.team;
  saveSettings(ctx.db, board.id, {
    ...board.linear,
    on: true,
    team: team.id,
    label: v.label.trim(),
    comments: v.comments,
    state: 'ok',
    note: '',
    ...(moved ? { cursor: 0, at: 0 } : {}),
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
    saveSettings(ctx.db, boardId, { ...fresh(ctx, boardId).linear, repaired: REPAIR_VERSION }); // all just read
    return n;
  } catch (error) {
    throw new Error(linearTrouble(error), { cause: error });
  } finally {
    if ((ok || last) && fresh(ctx, boardId).linear.on) await ctx.jobs.linearSchedule(boardId, true);
  }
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
