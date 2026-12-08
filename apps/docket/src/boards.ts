// Boards and what belongs to a board as a whole: its members and their roles, invitations, the agents its members
// gave it, its statuses, labels, projects, saved views and pipeline settings.
import {
  ROLE_TYPE,
  STATUS_ROLES,
  STATUS_TYPES,
  roleAtLeast,
  type BoardKind,
  type BoardRole,
  type EstimateScale,
  type StatusRole,
  type StatusType,
} from '@agentlab/core/docket-model';
import { and, count, eq, inArray, notInArray } from 'drizzle-orm';
import { agentsOf, boardFor, findBoard, ownedBoard, ownerOf, roleOn, type BoardRow, type PersonWho } from './access.ts';
import { DocketError, type Ctx } from './ctx.ts';
import { boardsWhere, DEFAULT_PIPELINE, insertBoard, labelIds, newId, savePipeline, type Writer } from './db/rows.ts';
import {
  boards,
  grants,
  invites,
  issues,
  labels,
  members,
  projects,
  redirects,
  statuses,
  views,
  type LinearSettings,
  type PipelineSettings,
} from './db/schema.ts';
import { log } from './history.ts';
import { addNotice } from './inbox.ts';
import { inCluster, person } from './people.ts';

export type StatusRow = typeof statuses.$inferSelect;

export const LINEAR_OFF: LinearSettings = {
  on: false,
  team: '',
  label: '',
  comments: true,
  state: 'off',
  note: '',
  at: 0,
  cursor: '',
  teams: [],
};

// Linear's default workflow colours.
const DEFAULT_STATUSES: { name: string; type: StatusType; color: string; role: StatusRole }[] = [
  { name: 'Backlog', type: 'backlog', color: '#bec2c8', role: 'backlog' },
  { name: 'Ready', type: 'unstarted', color: '#e2e2e2', role: 'ready' },
  { name: 'Working', type: 'started', color: '#f2c94c', role: 'working' },
  { name: 'Review', type: 'started', color: '#0f783c', role: 'review' },
  { name: 'Done', type: 'completed', color: '#5e6ad2', role: 'done' },
  { name: 'Canceled', type: 'canceled', color: '#95a2b3', role: 'canceled' },
];

const ROLE_WORD: Record<StatusRole, string> = {
  backlog: 'later work is filed',
  ready: 'the agent picks up',
  working: 'the agent works',
  review: 'pull requests are reviewed',
  done: 'done work goes',
  canceled: 'canceled work goes',
};

// --- boards ---------------------------------------------------------------------------------------------------------

export function createBoard(ctx: Ctx, who: PersonWho, kind: BoardKind, key: string, name: string): BoardRow {
  if (!inCluster(ctx, who.email)) throw new DocketError('You are not one of this cluster’s people.', 403);
  if (findBoard(ctx, key)) throw new DocketError(`${key} is taken: pick another key.`);
  const id = newId();
  const now = ctx.now();
  const row: BoardRow = {
    id,
    kind,
    key,
    name: name.trim().replace(/\s+/g, ' '),
    description: '',
    owner: who.email,
    nextNumber: 1,
    estimates: 'fibonacci',
    pipeline: DEFAULT_PIPELINE,
    linear: LINEAR_OFF,
    archived: false,
    created: now,
  };
  ctx.db.transaction((tx) => {
    insertBoard(tx, row);
    if (kind === 'team') tx.insert(members).values({ board: id, email: who.email, role: 'owner' }).run();
    else grantOwnAgents(tx, row, agentsOf(ctx, who.email));
    DEFAULT_STATUSES.forEach((s, n) => {
      tx.insert(statuses)
        .values({ id: newId(), board: id, ...s, position: n, linear: '' })
        .run();
    });
  });
  return row;
}

export function editBoard(
  ctx: Ctx,
  who: PersonWho,
  ref: string,
  values: {
    key?: string | undefined;
    name?: string | undefined;
    description?: string | undefined;
    estimates?: EstimateScale | undefined;
  },
): BoardRow {
  const board = boardFor(ctx, who, ref, 'owner');
  if (values.key && values.key !== board.key) {
    const other = findBoard(ctx, values.key);
    if (other && other.id !== board.id) throw new DocketError(`${values.key} is taken: pick another key.`);
  }
  const set = {
    ...(values.key ? { key: values.key } : {}),
    ...(values.name ? { name: values.name.trim().replace(/\s+/g, ' ') } : {}),
    ...(values.description === undefined ? {} : { description: values.description }),
    ...(values.estimates ? { estimates: values.estimates } : {}),
  };
  ctx.db.transaction((tx) => {
    if (Object.keys(set).length) tx.update(boards).set(set).where(eq(boards.id, board.id)).run();
    if (!set.key || set.key === board.key) return;
    // the old identifiers (ENG-12) keep leading to their issues
    for (const issue of tx
      .select({ id: issues.id, number: issues.number })
      .from(issues)
      .where(eq(issues.board, board.id))
      .all()) {
      const key = `${board.key}-${issue.number}`;
      tx.insert(redirects)
        .values({ key, issue: issue.id })
        .onConflictDoUpdate({ target: redirects.key, set: { issue: issue.id } })
        .run();
    }
  });
  return { ...board, ...set };
}

export function archiveBoard(ctx: Ctx, who: PersonWho, ref: string): BoardRow {
  const board = boardFor(ctx, who, ref, 'owner');
  ctx.db.update(boards).set({ archived: true }).where(eq(boards.id, board.id)).run();
  return { ...board, archived: true };
}

export function restoreBoard(ctx: Ctx, who: PersonWho, ref: string): BoardRow {
  const board = ownedBoard(ctx, who, ref);
  if (!board.archived) throw new DocketError(`${board.key} is not archived.`);
  ctx.db.update(boards).set({ archived: false }).where(eq(boards.id, board.id)).run();
  return { ...board, archived: false };
}

// The archived boards a person owns, newest first, with how many issues each holds.
export function archivedBoards(ctx: Ctx, email: string) {
  return boardsWhere(ctx.db, eq(boards.archived, true))
    .filter((b) => roleOn(ctx, b, email) === 'owner')
    .sort((a, b) => b.created - a.created)
    .map((b) => ({
      id: b.id,
      key: b.key,
      name: b.name,
      kind: b.kind,
      linear: b.linear.on,
      issues: ctx.db.select({ n: count() }).from(issues).where(eq(issues.board, b.id)).get()?.n ?? 0,
    }));
}

// --- members, invitations, grants --------------------------------------------------------------------------------

function owners(ctx: Ctx, board: BoardRow): string[] {
  return ctx.db
    .select({ email: members.email })
    .from(members)
    .where(and(eq(members.board, board.id), eq(members.role, 'owner')))
    .all()
    .map((r) => r.email);
}

export function boardOwners(ctx: Ctx, board: BoardRow): string[] {
  return board.kind === 'private' ? [board.owner] : owners(ctx, board);
}

function teamBoard(board: BoardRow): void {
  if (board.kind === 'private') {
    throw new DocketError('A private board is yours alone: move issues to a team board to share them.');
  }
}

export async function setMember(ctx: Ctx, who: PersonWho, ref: string, email: string, role: BoardRole): Promise<void> {
  const board = boardFor(ctx, who, ref, 'owner');
  teamBoard(board);
  const them = email.trim().toLowerCase();
  if (!inCluster(ctx, them)) throw new DocketError(`${them} is not one of this cluster’s people.`);
  const was = roleOn(ctx, board, them);
  if (was === 'owner' && role !== 'owner' && owners(ctx, board).length === 1) {
    throw new DocketError('A board keeps at least one owner: make someone else an owner first.');
  }
  ctx.db
    .insert(members)
    .values({ board: board.id, email: them, role })
    .onConflictDoUpdate({ target: [members.board, members.email], set: { role } })
    .run();
  ctx.db
    .delete(invites)
    .where(and(eq(invites.board, board.id), eq(invites.email, them)))
    .run();
  if (!was) await addNotice(ctx, { person: them, board, issue: null, kind: 'invite', by: `person:${who.email}` });
  if (!roleAtLeast(role, 'member')) capGrants(ctx, board, them);
}

// A member's agents keep no more than what the member's role now allows.
function capGrants(ctx: Ctx, board: BoardRow, email: string): void {
  for (const agent of agentsOf(ctx, email)) {
    ctx.db
      .update(grants)
      .set({ level: 'read' })
      .where(and(eq(grants.board, board.id), eq(grants.agent, agent)))
      .run();
  }
}

// An owner removes anyone; anyone may leave; the last owner can't.
export function removeMember(ctx: Ctx, who: PersonWho, ref: string, email: string): BoardRow {
  const them = email.trim().toLowerCase();
  const board = boardFor(ctx, who, ref, them === who.email ? 'viewer' : 'owner');
  teamBoard(board);
  const role = roleOn(ctx, board, them);
  if (!role) throw new DocketError(`${them} is not on this board.`);
  if (role === 'owner' && owners(ctx, board).length === 1) {
    throw new DocketError('The last owner can’t leave: make someone else an owner first.');
  }
  ctx.db.transaction((tx) => {
    tx.delete(members)
      .where(and(eq(members.board, board.id), eq(members.email, them)))
      .run();
    for (const agent of agentsOf(ctx, them)) {
      tx.delete(grants)
        .where(and(eq(grants.board, board.id), eq(grants.agent, agent)))
        .run();
    }
  });
  return board;
}

// Someone @mentioned a person not on a team board: its owners decide whether they come in.
export async function invite(ctx: Ctx, board: BoardRow, email: string, by: string): Promise<boolean> {
  if (board.kind !== 'team' || roleOn(ctx, board, email)) return false;
  const known = ctx.db
    .select()
    .from(invites)
    .where(and(eq(invites.board, board.id), eq(invites.email, email)))
    .get();
  if (known) return false;
  ctx.db.insert(invites).values({ board: board.id, email, by, at: ctx.now() }).run();
  for (const owner of owners(ctx, board)) {
    await addNotice(ctx, { person: owner, board, issue: null, kind: 'invite', by: `person:${by}` });
  }
  return true;
}

export async function answerInvite(
  ctx: Ctx,
  who: PersonWho,
  ref: string,
  email: string,
  accept: boolean,
  role: BoardRole,
): Promise<string> {
  const board = boardFor(ctx, who, ref, 'owner');
  const them = email.trim().toLowerCase();
  const asked = ctx.db
    .select()
    .from(invites)
    .where(and(eq(invites.board, board.id), eq(invites.email, them)))
    .get();
  if (!asked) throw new DocketError('Nobody asked for that.');
  if (!accept) {
    ctx.db
      .delete(invites)
      .where(and(eq(invites.board, board.id), eq(invites.email, them)))
      .run();
    return 'Not added.';
  }
  await setMember(ctx, who, board.id, them, role);
  return `Added ${person(ctx, them)?.name ?? them}.`;
}

export function setGrant(
  ctx: Ctx,
  who: PersonWho,
  ref: string,
  agent: string,
  level: 'none' | 'read' | 'work',
): string {
  const board = boardFor(ctx, who, ref, 'viewer');
  if (ownerOf(ctx, agent) !== who.email) throw new DocketError('You can give a board only to your own agents.', 403);
  const role = roleOn(ctx, board, who.email);
  if (level === 'work' && !roleAtLeast(role, 'member')) {
    throw new DocketError('You can read this board, so your agent can at most read it.');
  }
  if (level === 'none') {
    ctx.db
      .delete(grants)
      .where(and(eq(grants.board, board.id), eq(grants.agent, agent)))
      .run();
    return `${agent} no longer sees ${board.key}.`;
  }
  ctx.db
    .insert(grants)
    .values({ board: board.id, agent, level, by: who.email })
    .onConflictDoUpdate({ target: [grants.board, grants.agent], set: { level, by: who.email } })
    .run();
  return level === 'work' ? `${agent} works on ${board.key}.` : `${agent} reads ${board.key}.`;
}

// A private board is its person's alone, so their own agents work on it; a grant they already chose stays. Returns
// how many agents got one.
export function grantOwnAgents(db: Writer, board: BoardRow, agents: string[]): number {
  let given = 0;
  for (const agent of agents) {
    given += db
      .insert(grants)
      .values({ board: board.id, agent, level: 'work', by: board.owner })
      .onConflictDoNothing()
      .run().changes;
  }
  return given;
}

// --- statuses ---------------------------------------------------------------------------------------------------

export function statusesOf(ctx: Ctx, board: string): StatusRow[] {
  return ctx.db
    .select()
    .from(statuses)
    .where(eq(statuses.board, board))
    .all()
    .sort(
      (a, b) =>
        STATUS_TYPES.indexOf(a.type) - STATUS_TYPES.indexOf(b.type) ||
        a.position - b.position ||
        a.name.localeCompare(b.name),
    );
}

export function statusById(ctx: Ctx, board: string, id: string): StatusRow | undefined {
  return ctx.db
    .select()
    .from(statuses)
    .where(and(eq(statuses.board, board), eq(statuses.id, id)))
    .get();
}

export type StatusOf = (board: string, id: string) => StatusRow | undefined;

// statusById over these boards' statuses, read at once.
export function statusLookup(ctx: Ctx, boardIds: string[]): StatusOf {
  const byId = new Map(
    ctx.db
      .select()
      .from(statuses)
      .where(inArray(statuses.board, boardIds))
      .all()
      .map((s) => [s.id, s]),
  );
  return (board, id) => {
    const s = byId.get(id);
    return s?.board === board ? s : undefined;
  };
}

// A status by its id or its name (case aside).
export function statusByRef(ctx: Ctx, board: string, ref: string): StatusRow | undefined {
  const want = ref.trim().toLowerCase();
  return statusesOf(ctx, board).find((s) => s.id.toLowerCase() === want || s.name.toLowerCase() === want);
}

export function roleStatus(ctx: Ctx, board: string, role: StatusRole): StatusRow {
  const found = statusesOf(ctx, board).find((s) => s.role === role);
  if (!found) throw new Error(`board ${board} has no ${role} status`);
  return found;
}

export interface StatusInput {
  id?: string | undefined;
  name: string;
  type: StatusType;
  color: string;
  role?: StatusRole | null | undefined;
  linear?: string | undefined;
}

// Checked: names unique, each role exactly once and on a status of its type.
export function checkStatuses(rows: StatusInput[]): StatusInput[] {
  const out: StatusInput[] = rows.map((r) => ({ ...r, name: r.name.trim().replace(/\s+/g, ' ').slice(0, 40) }));
  for (const s of out) {
    if (!s.name) throw new DocketError('Every status needs a name.');
    if (s.role && ROLE_TYPE[s.role] !== s.type) {
      throw new DocketError(`${s.name}: a ${s.type} status can’t be where ${ROLE_WORD[s.role]}.`);
    }
  }
  if (new Set(out.map((s) => s.name.toLowerCase())).size !== out.length)
    throw new DocketError('Two statuses share a name.');
  for (const role of STATUS_ROLES) {
    if (out.filter((s) => s.role === role).length !== 1) {
      throw new DocketError(`One status must be where ${ROLE_WORD[role]}.`);
    }
  }
  return out;
}

// Replace a board's statuses; an issue in a status that went moves to the one with its role, else its type.
export function setStatuses(ctx: Ctx, who: PersonWho, ref: string, rows: StatusInput[]): void {
  const board = boardFor(ctx, who, ref, 'owner');
  const checked = checkStatuses(rows);
  const old = new Map(statusesOf(ctx, board.id).map((s) => [s.id, s]));
  const kept = checked.map((s, n) => ({
    id: s.id && old.has(s.id) ? s.id : newId(),
    board: board.id,
    name: s.name,
    type: s.type,
    color: s.color,
    position: n,
    role: s.role ?? null,
    linear: s.linear ?? old.get(s.id ?? '')?.linear ?? '',
  }));
  const ids = kept.map((s) => s.id);
  const now = ctx.now();
  ctx.db.transaction((tx) => {
    for (const s of kept) tx.insert(statuses).values(s).onConflictDoUpdate({ target: statuses.id, set: s }).run();
    const orphaned = tx
      .select({ id: issues.id, status: issues.status })
      .from(issues)
      .where(and(eq(issues.board, board.id), notInArray(issues.status, ids)))
      .all();
    for (const issue of orphaned) {
      const gone = old.get(issue.status);
      const to =
        kept.find((s) => gone?.role && s.role === gone.role) ??
        kept.find((s) => s.type === gone?.type) ??
        kept.find((s) => s.role === 'backlog');
      if (!to) continue;
      tx.update(issues).set({ status: to.id, entered: now }).where(eq(issues.id, issue.id)).run();
      log(
        ctx,
        issue.id,
        'moved',
        `person:${who.email}`,
        gone?.name ?? issue.status,
        to.name,
        'its status was removed',
        {
          db: tx,
          cause: 'board',
        },
      );
    }
    tx.delete(statuses)
      .where(and(eq(statuses.board, board.id), notInArray(statuses.id, ids)))
      .run();
  });
}

// --- labels, projects, views, settings ---------------------------------------------------------------------------

export function labelsOf(ctx: Ctx, board: string): { name: string; color: string }[] {
  return ctx.db
    .select({ name: labels.name, color: labels.color })
    .from(labels)
    .where(eq(labels.board, board))
    .all()
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

export function setLabels(ctx: Ctx, who: PersonWho, ref: string, rows: { name: string; color: string }[]): void {
  const board = boardFor(ctx, who, ref, 'member');
  const seen = new Map<string, { name: string; color: string }>();
  for (const r of rows) {
    const name = r.name.trim().replace(/\s+/g, ' ');
    if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), { name, color: r.color });
  }
  // a label kept (any case) keeps its issues; one left out goes from them too
  ctx.db.transaction((tx) => {
    const ids = labelIds(
      tx,
      board.id,
      [...seen.values()].map((l) => l.name),
    );
    [...seen.values()].forEach((l, n) => {
      tx.update(labels)
        .set(l)
        .where(eq(labels.id, ids[n] ?? ''))
        .run();
    });
    tx.delete(labels)
      .where(and(eq(labels.board, board.id), notInArray(labels.id, ids)))
      .run();
  });
}

export function projectsOf(ctx: Ctx, board: string): (typeof projects.$inferSelect)[] {
  return ctx.db
    .select()
    .from(projects)
    .where(eq(projects.board, board))
    .all()
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function setProjects(
  ctx: Ctx,
  who: PersonWho,
  ref: string,
  rows: { id?: string | undefined; name: string; repo: string }[],
): void {
  const board = boardFor(ctx, who, ref, 'member');
  const before = new Map(projectsOf(ctx, board.id).map((p) => [p.id, p]));
  const old = new Set(before.keys());
  if (new Set(rows.map((r) => r.name.trim().toLowerCase())).size !== rows.length) {
    throw new DocketError('Two projects share a name.');
  }
  const kept = rows.map((r) => ({
    id: r.id && old.has(r.id) ? r.id : newId(),
    board: board.id,
    name: r.name.trim(),
    repo: r.repo.trim(),
    linear: before.get(r.id ?? '')?.linear ?? '',
  }));
  // a project left out leaves its issues without one
  ctx.db.transaction((tx) => {
    for (const p of kept) tx.insert(projects).values(p).onConflictDoUpdate({ target: projects.id, set: p }).run();
    tx.delete(projects)
      .where(
        and(
          eq(projects.board, board.id),
          notInArray(
            projects.id,
            kept.map((p) => p.id),
          ),
        ),
      )
      .run();
  });
}

export function viewsFor(ctx: Ctx, board: string, email: string): (typeof views.$inferSelect)[] {
  return ctx.db
    .select()
    .from(views)
    .where(eq(views.board, board))
    .all()
    .filter((v) => v.shared || v.person === email)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface ViewInput {
  id?: string | undefined;
  name: string;
  shared?: boolean | undefined;
  filters: Record<string, unknown>;
  group: string;
  sort: string;
  layout: 'board' | 'list';
}

export function saveView(ctx: Ctx, who: PersonWho, ref: string, view: ViewInput): string {
  const board = boardFor(ctx, who, ref, 'viewer');
  const shared = view.shared === true;
  const role = roleOn(ctx, board, who.email);
  if (shared && !roleAtLeast(role, 'member')) {
    throw new DocketError('Viewers keep their views to themselves.');
  }
  const old = view.id ? ctx.db.select().from(views).where(eq(views.id, view.id)).get() : undefined;
  if (old && (old.board !== board.id || (old.person !== who.email && !old.shared))) {
    throw new DocketError('No such view.', 404);
  }
  if (old && old.person !== who.email && !roleAtLeast(role, 'member')) {
    throw new DocketError('You can read this board, not change its shared views.', 403);
  }
  if (old && old.person !== who.email && !shared && role !== 'owner') {
    throw new DocketError('Only its maker or a board owner stops sharing a view.', 403);
  }
  const row = {
    id: old?.id ?? newId(),
    board: board.id,
    person: old?.person ?? who.email,
    shared,
    name: view.name.trim().replace(/\s+/g, ' '),
    filters: view.filters,
    group: view.group,
    sort: view.sort,
    layout: view.layout,
  };
  const mine = viewsFor(ctx, board.id, who.email).filter((v) => v.id !== row.id);
  if (mine.length >= 50) throw new DocketError('A board keeps 50 views at most.');
  ctx.db.insert(views).values(row).onConflictDoUpdate({ target: views.id, set: row }).run();
  return row.name;
}

export function deleteView(ctx: Ctx, who: PersonWho, ref: string, id: string): void {
  const board = boardFor(ctx, who, ref, 'viewer');
  const view = ctx.db
    .select()
    .from(views)
    .where(and(eq(views.id, id), eq(views.board, board.id)))
    .get();
  if (!view || (view.person !== who.email && !view.shared)) throw new DocketError('No such view.', 404);
  if (view.person !== who.email && roleOn(ctx, board, who.email) !== 'owner') {
    throw new DocketError('Only its maker or a board owner removes a shared view.', 403);
  }
  ctx.db.delete(views).where(eq(views.id, id)).run();
}

export function setPipeline(
  ctx: Ctx,
  who: PersonWho,
  ref: string,
  values: { [K in keyof PipelineSettings]?: PipelineSettings[K] | undefined },
): PipelineSettings {
  const board = boardFor(ctx, who, ref, 'owner');
  const given = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
  const pipeline: PipelineSettings = { ...board.pipeline, ...given };
  if (values.agent && ownerOf(ctx, values.agent) !== who.email) throw new DocketError('Pick one of your own agents.');
  if (pipeline.autoPickup && !pipeline.agent) pipeline.agent = agentsOf(ctx, who.email)[0] ?? '';
  if (pipeline.autoPickup && !pipeline.agent) throw new DocketError('You have no agent to pick issues up.');
  savePipeline(ctx.db, board.id, pipeline);
  return pipeline;
}

export function setLinear(ctx: Ctx, board: BoardRow, linear: LinearSettings): void {
  ctx.db.update(boards).set({ linear }).where(eq(boards.id, board.id)).run();
}

// The next number of a board's issues (ENG-12), taken; one a synced issue already shows as its Linear key is skipped.
export function takeNumber(ctx: Ctx, board: string): number {
  const row = ctx.db.select({ n: boards.nextNumber, key: boards.key }).from(boards).where(eq(boards.id, board)).get();
  let n = row?.n ?? 1;
  const shown = (k: number) =>
    ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(and(eq(issues.board, board), eq(issues.linearKey, `${row?.key ?? ''}-${k}`)))
      .get() !== undefined;
  while (shown(n)) n++;
  ctx.db
    .update(boards)
    .set({ nextNumber: n + 1 })
    .where(eq(boards.id, board))
    .run();
  return n;
}

// The boards a person is not on (what an admin sees counts of).
export function otherBoards(ctx: Ctx, email: string): BoardRow[] {
  return boardsWhere(ctx.db, eq(boards.archived, false)).filter((b) => !roleOn(ctx, b, email));
}
