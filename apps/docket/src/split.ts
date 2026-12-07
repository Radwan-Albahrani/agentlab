// A run's plan the owner OK'd in more than one pull request: its later parts become sub-issues of the run's issue, in
// the board's backlog, each blocked by the part before it (the first by the issue itself). Made once per part key, so
// the agent's outbox sending the split again changes nothing.
import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { toDocket } from '@agentlab/contracts/docket-link';
import { ownerOf } from './access.ts';
import { DocketError, type Ctx } from './ctx.ts';
import { issues, relations, runs } from './db/schema.ts';
import { newId } from './boards.ts';
import { log } from './history.ts';
import { identifier } from './inbox.ts';
import { createIssue } from './issues.ts';
import { boardRow } from './runs.ts';

type Split = z.output<(typeof toDocket)['split']['input']>;

export async function split(ctx: Ctx, agent: string, input: Split): Promise<{ issues: string[] }> {
  const run = ctx.db.select().from(runs).where(eq(runs.id, input.runId)).get();
  const owner = ownerOf(ctx, agent);
  if (!run || run.agent !== agent || !owner) throw new DocketError(`No run ${input.runId} of ${agent}.`, 404);
  const parent = ctx.db.select().from(issues).where(eq(issues.id, run.issue)).get();
  if (!parent) throw new DocketError('The run has no issue.', 404);
  const board = boardRow(ctx, parent.board);
  const who = { kind: 'agent' as const, agent, owner };
  const by = `agent:${agent}`;
  const made: string[] = [];
  let before = parent.id;
  for (const part of input.parts) {
    const known = ctx.db.select().from(issues).where(eq(issues.part, part.key)).get();
    const issue =
      known ??
      (await createIssue(
        ctx,
        who,
        board,
        { title: part.title, body: part.body, parent: parent.id },
        {
          creator: { kind: 'agent', agent },
        },
      ));
    if (!known) ctx.db.update(issues).set({ part: part.key }).where(eq(issues.id, issue.id)).run();
    blocks(ctx, before, issue.id, by, identifier(board, parent), identifier(board, issue));
    made.push(identifier(board, issue));
    before = issue.id;
  }
  return { issues: made };
}

// `src` blocks `to`, once.
function blocks(ctx: Ctx, src: string, to: string, by: string, srcName: string, toName: string): void {
  const known = ctx.db
    .select()
    .from(relations)
    .where(and(eq(relations.gone, false), eq(relations.issue, src), eq(relations.type, 'blocks'), eq(relations.to, to)))
    .get();
  if (known) return;
  ctx.db.insert(relations).values({ id: newId(), issue: src, type: 'blocks', to }).run();
  log(ctx, src, 'related', by, 'blocks', toName);
  log(ctx, to, 'related', by, 'blocked_by', srcName);
}
