// What the Linear sync keeps in the database (below the features, as the rows of boards and issues read it): a board's settings (board_linear, its teams, its re-sync job), an issue's
// link to its Linear issue (issue_linear) and the values sent to Linear (linear_pushes). The only place that knows how
// these tables map to the shapes the rest of the service reads.
import { and, desc, eq, inArray, notInArray } from 'drizzle-orm';
import type { Writer } from '../../utils/database.ts';
import {
  boardLinear,
  boardLinearTeams,
  issueLinear,
  linearJobs,
  linearPushes,
  type LinearPerson,
  type LinearRef,
  type LinearRepair,
  type LinearSettings,
  type LinearSync,
} from './schema.ts';

export const LINEAR_OFF: LinearSettings = {
  on: false,
  team: '',
  label: '',
  comments: true,
  state: 'off',
  note: '',
  at: 0,
  cursor: 0,
  teams: [],
};

// --- a board's settings --------------------------------------------------------------------------------------------

type SettingsRow = typeof boardLinear.$inferSelect;

function personOf(id: string, name: string, email: string, avatar: string): LinearPerson | undefined {
  return id ? { id, name, email, avatar } : undefined;
}

function settingsOf(row: SettingsRow | null, teams: LinearSettings['teams'], repair: LinearRepair | undefined) {
  if (!row) return { ...LINEAR_OFF, teams };
  const me = personOf(row.meId, row.meName, row.meEmail, row.meAvatar);
  const settings: LinearSettings = {
    on: row.on,
    team: row.team,
    label: row.label,
    comments: row.comments,
    state: row.state,
    note: row.note,
    at: row.lastOkMs,
    cursor: row.cursorMs,
    teams,
    repaired: row.repaired,
  };
  if (row.keyBy) settings.by = row.keyBy;
  if (me) settings.me = me;
  if (repair) settings.repair = repair;
  return settings;
}

// The boards' Linear settings, by board id (a board with no row is one never connected).
export function settingsOfBoards(db: Writer, ids: string[]): Map<string, LinearSettings> {
  const rows = new Map(
    db
      .select()
      .from(boardLinear)
      .where(inArray(boardLinear.board, ids))
      .all()
      .map((r) => [r.board, r]),
  );
  const teams = new Map<string, LinearSettings['teams']>();
  for (const t of db.select().from(boardLinearTeams).where(inArray(boardLinearTeams.board, ids)).all()) {
    teams.set(t.board, [...(teams.get(t.board) ?? []), { id: t.id, key: t.key, name: t.name }]);
  }
  const repairs = new Map<string, LinearRepair>();
  for (const j of db
    .select()
    .from(linearJobs)
    .where(and(inArray(linearJobs.board, ids), eq(linearJobs.kind, 'repair')))
    .all()) {
    repairs.set(j.board, {
      state: j.state,
      done: j.done,
      total: j.total,
      changed: j.changed,
      at: j.atMs,
      note: j.note,
    });
  }
  return new Map(ids.map((id) => [id, settingsOf(rows.get(id) ?? null, teams.get(id) ?? [], repairs.get(id))]));
}

// A board's Linear settings written whole; its teams and re-sync only when they differ from what is kept.
export function saveSettings(db: Writer, board: string, s: LinearSettings): void {
  const values = {
    on: s.on,
    team: s.team,
    label: s.label,
    comments: s.comments,
    state: s.state,
    note: s.note,
    lastOkMs: s.at,
    cursorMs: s.cursor,
    keyBy: s.by ?? '',
    meId: s.me?.id ?? '',
    meName: s.me?.name ?? '',
    meEmail: s.me?.email ?? '',
    meAvatar: s.me?.avatar ?? '',
    repaired: s.repaired ?? 0,
  };
  db.insert(boardLinear)
    .values({ board, ...values })
    .onConflictDoUpdate({ target: boardLinear.board, set: values })
    .run();
  const kept = db.select().from(boardLinearTeams).where(eq(boardLinearTeams.board, board)).all();
  const same =
    kept.length === s.teams.length &&
    s.teams.every((t) => kept.some((k) => k.id === t.id && k.name === t.name && k.key === t.key));
  if (!same) {
    db.delete(boardLinearTeams).where(eq(boardLinearTeams.board, board)).run();
    for (const t of s.teams)
      db.insert(boardLinearTeams)
        .values({ board, ...t })
        .onConflictDoNothing()
        .run();
  }
  const r = s.repair;
  if (!r || r.state === '') {
    db.delete(linearJobs)
      .where(and(eq(linearJobs.board, board), eq(linearJobs.kind, 'repair')))
      .run();
    return;
  }
  const job = { state: r.state, done: r.done, total: r.total, changed: r.changed, atMs: r.at, note: r.note };
  db.insert(linearJobs)
    .values({ board, kind: 'repair', ...job })
    .onConflictDoUpdate({ target: [linearJobs.board, linearJobs.kind], set: job })
    .run();
}

// --- an issue's link ------------------------------------------------------------------------------------------------

// An issue's link to Linear as the rest of the service reads it ('' and 0: none).
export interface IssueLink {
  linearId: string;
  linearKey: string;
  linearUrl: string;
  linearSeen: number; // Linear's updatedAt (ms) when last pulled or pushed
  linearSync: LinearSync;
  linearAssignee: LinearPerson | null; // Linear's assignee when they are not on the board
  linearParent: LinearRef | null; // a parent in Linear that is not on the board
}

export const LINK_KEYS = [
  'linearId',
  'linearKey',
  'linearUrl',
  'linearSeen',
  'linearSync',
  'linearAssignee',
  'linearParent',
] as const satisfies readonly (keyof IssueLink)[];

export const NO_LINK: IssueLink = {
  linearId: '',
  linearKey: '',
  linearUrl: '',
  linearSeen: 0,
  linearSync: { state: '', note: '' },
  linearAssignee: null,
  linearParent: null,
};

type LinkRow = typeof issueLinear.$inferSelect;

export function linkOf(row: LinkRow | null | undefined): IssueLink {
  if (!row) return NO_LINK;
  return {
    linearId: row.linearId ?? '',
    linearKey: row.linearKey ?? '',
    linearUrl: row.url ?? '',
    linearSeen: row.seenMs,
    linearSync: { state: row.sync, note: row.note },
    linearAssignee: row.assigneeId
      ? {
          id: row.assigneeId,
          name: row.assigneeName ?? '',
          email: row.assigneeEmail ?? '',
          avatar: row.assigneeAvatar ?? '',
        }
      : null,
    linearParent: row.parentId
      ? {
          id: row.parentId,
          identifier: row.parentKey ?? '',
          title: row.parentTitle ?? '',
          url: row.parentUrl ?? '',
          state: row.parentState ?? '',
          type: row.parentType ?? '',
        }
      : null,
  };
}

// The count of changes waiting to go after one more (the sync machine's `changed`).
export const nextRev = (rev: number): number => rev + 1;

const nothing = (l: IssueLink) =>
  !l.linearId && !l.linearKey && !l.linearSeen && !l.linearSync.state && !l.linearAssignee && !l.linearParent;

// The link's values the patch holds written; the row goes when nothing is left of the link. A sync set to pending is a
// change waiting to go: the revision grows, so a push in flight cannot settle it.
export function saveLink(db: Writer, issue: string, patch: Partial<IssueLink>): void {
  const row = db.select().from(issueLinear).where(eq(issueLinear.issue, issue)).get();
  const next = { ...linkOf(row), ...patch };
  if (nothing(next)) {
    db.delete(issueLinear).where(eq(issueLinear.issue, issue)).run();
    return;
  }
  const kept = row?.rev ?? 0;
  const rev = patch.linearSync?.state === 'pending' ? nextRev(kept) : kept;
  const values = {
    linearId: next.linearId || null,
    linearKey: next.linearKey || null,
    url: next.linearUrl || null,
    seenMs: next.linearSeen,
    sync: next.linearSync.state || 'ok',
    note: next.linearSync.note,
    rev,
    assigneeId: next.linearAssignee?.id ?? null,
    assigneeName: next.linearAssignee?.name ?? null,
    assigneeEmail: next.linearAssignee?.email ?? null,
    assigneeAvatar: next.linearAssignee?.avatar ?? null,
    parentId: next.linearParent?.id ?? null,
    parentKey: next.linearParent?.identifier ?? null,
    parentTitle: next.linearParent?.title ?? null,
    parentUrl: next.linearParent?.url ?? null,
    parentState: next.linearParent?.state ?? null,
    parentType: next.linearParent?.type ?? null,
  };
  db.insert(issueLinear)
    .values({ issue, ...values })
    .onConflictDoUpdate({ target: issueLinear.issue, set: values })
    .run();
}

// Something changed here that Linear lacks: the issue is pending, and the push that reads it is the one that settles it.
export function markPending(db: Writer, issue: string): void {
  saveLink(db, issue, { linearSync: { state: 'pending', note: '' } });
}

export function revisionOf(db: Writer, issue: string): number {
  return db.select({ rev: issueLinear.rev }).from(issueLinear).where(eq(issueLinear.issue, issue)).get()?.rev ?? 0;
}

// --- what was sent --------------------------------------------------------------------------------------------------

const KEPT_PUSHES = 10; // per issue and field

export interface Push {
  value: string;
  pushedMs: number;
  remoteUpdatedMs: number;
}

export function recordPush(db: Writer, issue: string, field: string, push: Push): void {
  db.insert(linearPushes)
    .values({ issue, field, ...push })
    .onConflictDoUpdate({
      target: [linearPushes.issue, linearPushes.field, linearPushes.pushedMs],
      set: { value: push.value, remoteUpdatedMs: push.remoteUpdatedMs },
    })
    .run();
  const keep = db
    .select({ pushedMs: linearPushes.pushedMs })
    .from(linearPushes)
    .where(and(eq(linearPushes.issue, issue), eq(linearPushes.field, field)))
    .orderBy(desc(linearPushes.pushedMs))
    .limit(KEPT_PUSHES)
    .all()
    .map((r) => r.pushedMs);
  db.delete(linearPushes)
    .where(and(eq(linearPushes.issue, issue), eq(linearPushes.field, field), notInArray(linearPushes.pushedMs, keep)))
    .run();
}

export function lastPush(db: Writer, issue: string, field: string): Push | undefined {
  return db
    .select({
      value: linearPushes.value,
      pushedMs: linearPushes.pushedMs,
      remoteUpdatedMs: linearPushes.remoteUpdatedMs,
    })
    .from(linearPushes)
    .where(and(eq(linearPushes.issue, issue), eq(linearPushes.field, field)))
    .orderBy(desc(linearPushes.pushedMs))
    .limit(1)
    .get();
}

// Whether a change Linear shows (made at `atMs`) is no newer than the last value Docket pushed for the field: Docket's
// own echo, or older than what it sent.
export function isOurs(db: Writer, issue: string, field: string, atMs: number): boolean {
  const last = lastPush(db, issue, field);
  return last !== undefined && last.remoteUpdatedMs >= atMs;
}
