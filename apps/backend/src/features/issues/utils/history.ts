// An issue's history, append-only: every change with who made it (an actor key: person:<email>, agent:<id>[/<companion>],
// or a word such as linear or pipeline).
import { actorKey, type Actor, type MoveCause } from '@agentlab/core/docket-model';
import type { Ctx } from '../../../entry/docket/ctx.ts';

export function keyOf(by: Actor | string): string {
  return typeof by === 'string' ? by : actorKey(by);
}

// `cause`: a move's, who or what moved it.
export function log(
  ctx: Ctx,
  issue: string,
  kind: string,
  by: Actor | string,
  from = '',
  to = '',
  detail = '',
  { cause = '' }: { cause?: '' | MoveCause } = {},
): void {
  ctx.issues.addHistory({
    issue,
    at: ctx.now(),
    kind,
    by: keyOf(by),
    from: from.slice(0, 200),
    to: to.slice(0, 200),
    detail: detail.slice(0, 2000),
    cause,
  });
}

// How an actor key reads to people: a person's name, an agent's id, "Helper (sara's companion)".
export function nameOf(ctx: Ctx, key: string): string {
  if (key.startsWith('person:')) {
    const email = key.slice('person:'.length);
    return ctx.people.person(email)?.name ?? email;
  }
  if (key.startsWith('agent:')) {
    const [agent = '', companion] = key.slice('agent:'.length).split('/');
    if (!companion) return agent;
    return ctx.companions.companionsOf([agent]).find((c) => c.handle === companion)?.name ?? companion;
  }
  if (key.startsWith('linear:')) return key.slice('linear:'.length); // someone in Linear, by name (or email)
  return key === 'linear' ? 'Linear' : key;
}

export function actorName(ctx: Ctx, actor: Actor): string {
  return nameOf(ctx, actorKey(actor));
}

export function historyOf(ctx: Ctx, issue: string, limit = 300) {
  return ctx.issues
    .history(issue, limit)
    .map((h) => ({ at: h.at, kind: h.kind, by: nameOf(ctx, h.by), from: h.from, to: h.to, detail: h.detail }));
}
