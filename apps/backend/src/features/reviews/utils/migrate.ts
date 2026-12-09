// The first start after the Python companion: its queued reviews become review jobs, once.
import { z } from 'zod';
import { Origin } from '../../../companion/shapes.ts';
import { REVIEW } from '../review.machine.ts';
import { batch, queuedEntry, run } from './batch.ts';
import { COMP, save } from './host.ts';
import { joinBatch } from './join.ts';
import { dataOf, enqueue, jobIdFor, origins } from './queue.ts';
import type { Queued } from './read.ts';

// --- the Python companion's queue ---------------------------------------------------------------------------------

const PythonQueued = z.object({
  id: z.string(),
  repo: z.string(),
  number: z.number().int(),
  origin: Origin.nullable().optional(),
});

// The first start after the Python companion: its review_queue row ([{id, repo, number, origin}], in order) becomes
// review jobs, joined to the open batch (an entry already there keeps its place); safe to run again. -> how many.
export async function migrateQueued(rows: unknown = COMP.storeAll()['review_queue']): Promise<number> {
  const queue: z.infer<typeof PythonQueued>[] = [];
  for (const row of Array.isArray(rows) ? (rows as unknown[]) : []) {
    const q = PythonQueued.safeParse(row);
    if (q.success) queue.push(q.data);
    else COMP.event('failed', 'A queued review could not be carried over', { detail: JSON.stringify(row), ok: false });
  }
  let n = 0;
  for (const q of queue) {
    const item: Queued = { id: q.id, repo: q.repo, number: q.number, origin: q.origin ?? null };
    const had = queuedEntry(q.id);
    const e = had ?? (await joinBatch(item, jobIdFor(item, 'python')));
    if (had) {
      had.job ??= jobIdFor(item, 'python');
      if (!origins.has(had.job)) origins.set(had.job, item.origin);
    }
    save();
    await enqueue(e);
    n += 1;
  }
  const entries = [...run()];
  for (const e of entries) {
    // a queued entry the Python queue had lost: it gets its job too
    if (!REVIEW.is(e.state, 'queued') || e.task || e.job) continue;
    e.job = jobIdFor({ ...dataOf(e, null), origin: null }, `lost-${batch()?.card ?? ''}`);
    save();
    await enqueue(e);
    n += 1;
  }
  if (rows !== undefined) COMP.storeDelete(['review_queue']);
  return n;
}
