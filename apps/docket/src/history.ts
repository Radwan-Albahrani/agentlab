// An issue's history, append-only: every change with who made it (an actor key: person:<email>, agent:<id>[/<companion>],
// or a word such as linear or pipeline).
import { actorKey, type Actor, type MoveCause } from '@agentlab/core/docket-model';
import { and, desc, eq } from 'drizzle-orm';
import type { Ctx } from './ctx.ts';
import type { Writer } from './db/rows.ts';
import { companions, history } from './db/schema.ts';
import { person } from './people.ts';

export function keyOf(by: Actor | string): string {
  return typeof by === 'string' ? by : actorKey(by);
}

// `cause`: a move's, who or what moved it; `db`: the transaction it is part of.
export function log(
  ctx: Ctx,
  issue: string,
  kind: string,
  by: Actor | string,
  from = '',
  to = '',
  detail = '',
  { db = ctx.db, cause = '' }: { db?: Writer; cause?: '' | MoveCause } = {},
): void {
  db.insert(history)
    .values({
      issue,
      at: ctx.now(),
      kind,
      by: keyOf(by),
      from: from.slice(0, 200),
      to: to.slice(0, 200),
      detail: detail.slice(0, 2000),
      cause,
    })
    .run();
}

// How an actor key reads to people: a person's name, an agent's id, "Helper (sara's companion)".
export function nameOf(ctx: Ctx, key: string): string {
  if (key.startsWith('person:')) {
    const email = key.slice('person:'.length);
    return person(ctx, email)?.name ?? email;
  }
  if (key.startsWith('agent:')) {
    const [agent = '', companion] = key.slice('agent:'.length).split('/');
    if (!companion) return agent;
    const c = ctx.db
      .select({ name: companions.name })
      .from(companions)
      .where(and(eq(companions.agent, agent), eq(companions.handle, companion)))
      .get();
    return c?.name ?? companion;
  }
  if (key.startsWith('linear:')) return key.slice('linear:'.length); // someone in Linear, by name (or email)
  return key === 'linear' ? 'Linear' : key;
}

export function actorName(ctx: Ctx, actor: Actor): string {
  return nameOf(ctx, actorKey(actor));
}

export function historyOf(ctx: Ctx, issue: string, limit = 300) {
  return ctx.db
    .select()
    .from(history)
    .where(eq(history.issue, issue))
    .orderBy(desc(history.at), desc(history.id))
    .limit(limit)
    .all()
    .map((h) => ({ at: h.at, kind: h.kind, by: nameOf(ctx, h.by), from: h.from, to: h.to, detail: h.detail }));
}
