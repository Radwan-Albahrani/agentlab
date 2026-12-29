// A review whose code review is posted and that only waits on a linked machine (its phone test there) gives up its slot.
// At most as many reviews run without one as there are slots, so this machine never works more than twice the setting.
import type { Snapshot } from '@agentlab/core/bridge';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import type { Task } from '@/features/tasks/index.ts';
import type { ReviewEntry } from './shapes.ts';
import { batch, endedBatches, verdictOf } from './batch.ts';
import { config, log, reviewOf } from './host.ts';
import { now } from './lookup.ts';

export const LINKED_QUIET_MS = MINUTE_MS; // nothing here for this long, so a lead between two steps releases nothing

// Its findings are on GitHub: the whole review, or the code findings posted ahead of QA.
function codePosted(t: Task): boolean {
  const r = reviewOf(t);
  if (!r.head) return false;
  return r.published === r.head || (r.early?.head === r.head && r.early.summary !== '');
}

function offSlotCount(): number {
  const all = [batch(), ...endedBatches()].flatMap((b) => b?.prs ?? []);
  return all.filter((e) => e.off_slot && !verdictOf(e)).length;
}

// Whether the running review `e` now only waits on a linked machine; its slot goes once that is so, within the bound.
export function onLinkedMachine(e: ReviewEntry, t: Task, s: Snapshot): boolean {
  if (!s.linked || !codePosted(t)) {
    delete e.linked_since;
    return false;
  }
  e.linked_since ??= now();
  if (now() - e.linked_since < LINKED_QUIET_MS) return false;
  if (!e.off_slot && offSlotCount() < config.reviewSlots()) {
    e.off_slot = true;
    log.info('review gives up its slot while it waits on a linked machine:', e.id);
  }
  return true;
}
