// The common ways into a run for the core's tests: to its review, to its approved plan, a companion's answer.
import { eq } from 'drizzle-orm';
import { handovers } from '#backend/src/accounts/db/index.ts';
import { moveHandover, type HandoverEvent } from '#backend/src/features/reviews/handover.machine.ts';
import { decide, startRun } from '#backend/src/features/runs/accounts/utils/owner.ts';
import { dispatch, PLAN, PR, type World } from './world.ts';

// From a fresh start to its review: the review chat running, or the PR handed to the companion.
export async function toReview(w: World, d = dispatch()): Promise<void> {
  await w.do('start', startRun(d));
  await w.look();
  w.hand(w.t3.chats.at(-1)?.thread ?? '', 'card.json', PLAN, d.runId);
  await w.look();
  w.hand(w.facts(d.runId)?.thread ?? '', 'card.json', PR, d.runId);
  await w.look();
}

// A run planned in its chat with the owner's OK, its go-ahead owed.
export async function approved(w: World, d = dispatch({}, { plans: 'always' })): Promise<void> {
  await w.do('start', startRun(d));
  await w.look();
  w.hand(w.t3.chats.at(-1)?.thread ?? '', 'card.json', PLAN, d.runId);
  await w.look();
  await w.do('decide', decide({ runId: d.runId, ask: 'plan', yes: true, by: 'owner' }));
}

export function handed(w: World) {
  return w.deps.db.select().from(handovers).all();
}

// The companion moves a hand-over as the bridge would, through its machine.
export function companion(
  w: World,
  id: string,
  event: HandoverEvent,
  set: Partial<typeof handovers.$inferInsert> = {},
): void {
  const row = w.deps.db.select().from(handovers).where(eq(handovers.id, id)).get();
  if (!row) throw new Error(`no hand-over ${id}`);
  const state = moveHandover(row.state, event);
  const taken = event.type === 'take' ? { taken: w.nowS(), taker: 'leafy' } : {};
  w.deps.db
    .update(handovers)
    .set({ state, ...taken, ...set })
    .where(eq(handovers.id, id))
    .run();
}
