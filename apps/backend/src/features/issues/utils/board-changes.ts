// What a change to a board does to its issues: a new key keeps the old identifiers leading to them, and removed
// statuses move the issues in them.
import { and, eq, notInArray } from 'drizzle-orm';
import type { Ctx } from '@/entry/docket/ctx.ts';
import type { StatusRow } from '@/features/boards/index.ts';
import { issues, redirects } from '@/features/issues/schema.ts';
import { log } from './history.ts';

// The old identifiers (ENG-12) keep leading to their issues.
export function keepKeys(ctx: Ctx, board: string, oldKey: string): void {
  for (const issue of ctx.db
    .select({ id: issues.id, number: issues.number })
    .from(issues)
    .where(eq(issues.board, board))
    .all()) {
    ctx.db
      .insert(redirects)
      .values({ key: `${oldKey}-${issue.number}`, issue: issue.id })
      .onConflictDoUpdate({ target: redirects.key, set: { issue: issue.id } })
      .run();
  }
}

// An issue in a status that is not kept goes to the kept one with its role, else its type, else Backlog.
export function moveOrphaned(
  ctx: Ctx,
  board: string,
  kept: Pick<StatusRow, 'id' | 'name' | 'type' | 'role'>[],
  old: Map<string, StatusRow>,
  by: string,
): void {
  const orphaned = ctx.db
    .select({ id: issues.id, status: issues.status })
    .from(issues)
    .where(
      and(
        eq(issues.board, board),
        notInArray(
          issues.status,
          kept.map((s) => s.id),
        ),
      ),
    )
    .all();
  for (const issue of orphaned) {
    const gone = old.get(issue.status);
    const to =
      kept.find((s) => gone?.role && s.role === gone.role) ??
      kept.find((s) => s.type === gone?.type) ??
      kept.find((s) => s.role === 'backlog');
    if (!to) continue;
    ctx.db.update(issues).set({ status: to.id, entered: ctx.now() }).where(eq(issues.id, issue.id)).run();
    log(ctx, issue.id, 'moved', by, gone?.name ?? issue.status, to.name, 'its status was removed', { cause: 'board' });
  }
}
