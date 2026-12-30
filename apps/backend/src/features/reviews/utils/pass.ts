// The reviews' pass, run beside the tasks' pass: each step that acts on a review's task takes it in hand (claim).
import { stacksTick } from './ask.ts';
import { keepPosted, tidy } from './card.ts';
import { followEnded, followReruns, settle } from './finish.ts';
import { recordRefusals } from './guard.ts';
import { wakeHeld } from './request.ts';
import { declineQueued, requeueLost } from './run.ts';
import { resumePublishing } from './publish.ts';
import { keepSlots, markSlotWaits, useSlots } from './slots.ts';
import { wakeStackTops } from './stack-order.ts';

// Stacks moved on, the batch's reviews followed to their end, colleagues kept posted.
export async function tick(): Promise<void> {
  await useSlots();
  await stacksTick(); // first: a stack's next PR is queued in this same pass
  await tidy();
  await declineQueued(); // before requeueLost, which would put a lost one back in line
  await requeueLost();
  await wakeHeld(); // a usage limit or sign-in that ended wakes the reviews it held, whatever their own look says
  await wakeStackTops(); // a layer that ended with nobody to say so (its job failed) leaves no top waiting
  markSlotWaits();
  await recordRefusals();
  await resumePublishing(); // before settle: a review handed over when the companion went away is posted again
  await settle();
  await keepSlots();
  await followEnded();
  await followReruns();
  await keepPosted();
}
