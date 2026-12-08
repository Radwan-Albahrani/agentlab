// What a board holds that others read: its statuses, labels, projects and saved views.
import { STATUS_TYPES, type StatusRole } from '@agentlab/core/docket-model';
import { and, eq, inArray } from 'drizzle-orm';
import type { Ctx } from '../../../ctx.ts';
import { labels, projects, statuses, views } from '../../../db/schema.ts';

export type StatusRow = typeof statuses.$inferSelect;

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

export function labelsOf(ctx: Ctx, board: string): { name: string; color: string }[] {
  return ctx.db
    .select({ name: labels.name, color: labels.color })
    .from(labels)
    .where(eq(labels.board, board))
    .all()
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

export function projectsOf(ctx: Ctx, board: string): (typeof projects.$inferSelect)[] {
  return ctx.db
    .select()
    .from(projects)
    .where(eq(projects.board, board))
    .all()
    .sort((a, b) => a.name.localeCompare(b.name));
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
