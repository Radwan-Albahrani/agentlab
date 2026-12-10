// A board's Linear settings (board_linear, its teams, its re-sync job) as the rest of the service reads them: the only
// place that knows how these tables map to a board's `linear`.
import { and, eq, inArray } from 'drizzle-orm';
import type { Writer } from '@/utils/database.ts';
import {
  boardLinear,
  boardLinearTeams,
  linearJobs,
  type LinearPerson,
  type LinearRepair,
  type LinearSettings,
} from '@/features/boards/schema.ts';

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
