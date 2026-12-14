// The companion's 1.5 s pass, as far as the reviews go.
import { stacksTick } from './ask.ts';
import { keepPosted, tidy } from './card.ts';
import { followEnded, followReruns, settle } from './finish.ts';
import { tick as rereviews } from './rereview.ts';
import { declineQueued, requeueLost } from './run.ts';
import { keepSlots, useSlots } from './slots.ts';

// The 1.5 s pass's part: stacks moved on, the batch's reviews followed to their end, colleagues kept posted.
export async function tick(): Promise<void> {
  await useSlots();
  await stacksTick(); // first: a stack's next PR is queued in this same pass
  await rereviews(); // a reviewed PR whose pushes went quiet is queued
  await tidy();
  await declineQueued(); // before requeueLost, which would put a lost one back in line
  await requeueLost();
  await settle();
  await keepSlots();
  await followEnded();
  await followReruns();
  await keepPosted();
}
