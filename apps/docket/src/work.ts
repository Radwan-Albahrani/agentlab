// What each of a person's own agents is doing on Docket, for the hub's Agents page: its runs going now (with what waits
// on its owner) and the runs it finished or failed in the last six hours. Never another person's agents, admins
// included.
import { RUNNING, type Stage } from '@agentlab/docket';
import { and, eq, gt, inArray, isNotNull, or } from 'drizzle-orm';
import { agentsOf } from './access.ts';
import type { Ctx } from './ctx.ts';
import { boards, issues, runs } from './db/schema.ts';
import { identifier } from './inbox.ts';
import { startWhy } from './runs.ts';

export const RECENT_MS = 6 * 3600 * 1000;

export function work(ctx: Ctx, email: string) {
  const mine = agentsOf(ctx, email);
  if (!mine.length) return { agents: [] };
  const since = ctx.now() - RECENT_MS;
  const found = ctx.db
    .select()
    .from(runs)
    .where(and(inArray(runs.agent, mine), or(inArray(runs.stage, [...RUNNING]), gt(runs.updated, since))))
    .all();
  const rows = ctx.db
    .select()
    .from(issues)
    .where(
      and(
        eq(issues.archived, false),
        or(
          inArray(
            issues.id,
            found.map((r) => r.issue),
          ),
          isNotNull(issues.start),
        ),
      ),
    )
    .all();
  const issueOf = new Map(rows.map((i) => [i.id, i]));
  const keys = new Map(
    ctx.db
      .select({ id: boards.id, key: boards.key })
      .from(boards)
      .all()
      .map((b) => [b.id, b.key]),
  );
  const named = (i: (typeof rows)[number]) => ({
    identifier: identifier({ key: keys.get(i.board) ?? '' }, i),
    title: i.title,
  });
  // the issue's current run only: an older attempt is no longer what the issue is doing
  const current = (agent: string, test: (stage: Stage) => boolean) =>
    found
      .filter((r) => r.agent === agent && test(r.stage))
      .toSorted((a, b) => b.updated - a.updated)
      .flatMap((run) => {
        const issue = issueOf.get(run.issue);
        return issue?.run === run.id ? [{ run, issue }] : [];
      });
  return {
    agents: mine.map((agent) => {
      // an issue waiting on its owner's Start has no run yet
      const starts = rows
        .filter((i) => i.start?.state === 'ask' && i.assignee?.kind === 'agent' && i.assignee.agent === agent)
        .map((i) => {
          const s = i.start;
          const at = s?.at ?? i.updated;
          return {
            ...named(i),
            stage: null,
            note: '',
            pr: false,
            ask: { kind: 'start' as const, text: s?.about ? startWhy(ctx, s.about) : (s?.why ?? ''), at },
            started: at,
          };
        });
      const going = current(agent, (stage) => RUNNING.includes(stage)).map(({ run, issue }) => ({
        ...named(issue),
        stage: run.stage,
        note: run.detail,
        pr: run.pr !== null,
        ask: run.ask ? { kind: run.ask.kind, text: run.ask.text, at: run.ask.at } : null,
        started: run.started,
      }));
      const ended = (stage: Stage) =>
        current(agent, (s) => s === stage).flatMap(({ run, issue }) =>
          run.updated > since ? [{ ...named(issue), at: run.updated }] : [],
        );
      return { agent, runs: [...starts, ...going], done: ended('merged'), failed: ended('failed') };
    }),
  };
}
