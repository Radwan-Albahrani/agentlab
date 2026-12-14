// Re-reviews on new pushes: a pull request the companion already reviewed whose head moved is reviewed again only once its
// pushes have been quiet for REREVIEW_QUIET_MS, so a run of pushes makes one review, not one each. Each push restarts the
// wait. The poll of the open PRs (list.ts) is where a new head is seen. A review someone asks for (a chat message, the
// hub's Review button, a hand-over) never waits, and a PR whose author paused its re-reviews (pause.ts) is left to them.
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { going } from './batch.ts';
import { config, log, reviewOf, save, state } from './host.ts';
import { request } from './ask.ts';
import { now } from './lookup.ts';
import { isPaused } from './pause.ts';

export const REREVIEW_QUIET_MS = 30 * MINUTE_MS; // how long a PR's head must stand still before it is reviewed again

// Each PR's head at its newest review that published.
function reviewedHeads(): Map<string, string> {
  const newest = new Map<string, { start: string; head: string }>();
  for (const t of Object.values(state.tasks)) {
    const r = reviewOf(t);
    const had = newest.get(r.id ?? '');
    if (r.id && r.published && (!had || t.start > had.start)) newest.set(r.id, { start: t.start, head: r.published });
  }
  return new Map([...newest].map(([id, v]) => [id, v.head]));
}

// The pass's part: start the re-review of each reviewed PR whose head has been still for the quiet period.
export async function tick(): Promise<void> {
  if (!config.reviewsOn() || !state.pulls?.length) return;
  state.review_pushes ??= {};
  const waiting = state.review_pushes;
  let changed = false;
  const forget = (id: string): void => {
    if (id in waiting) {
      delete waiting[id];
      changed = true;
    }
  };
  const heads = reviewedHeads();
  for (const p of state.pulls) {
    const reviewed = heads.get(p.id);
    if (!reviewed || reviewed === p.head || !p.head || p.draft || p.author.endsWith('[bot]') || isPaused(p.id)) {
      forget(p.id);
      continue;
    }
    if (going(p.id)) continue; // under review now: the wait begins when it ends
    const seen = waiting[p.id];
    if (seen?.head !== p.head) {
      waiting[p.id] = { head: p.head, at: now() }; // a new push: the wait starts again
      changed = true;
    } else if (now() - seen.at >= REREVIEW_QUIET_MS) {
      forget(p.id);
      const problem = await request(p.repo, p.number, null, true);
      if (problem) {
        log.info(`re-review of ${p.id} not started:`, problem);
        waiting[p.id] = { head: p.head, at: now() }; // tried again after another quiet period
      } else {
        log.info(`re-review of ${p.id}: its pushes stood still for ${REREVIEW_QUIET_MS / MINUTE_MS} min`);
      }
      changed = true;
    }
  }
  for (const id of Object.keys(waiting)) if (!state.pulls.some((p) => p.id === id)) forget(id); // closed or merged
  if (changed) save();
}
