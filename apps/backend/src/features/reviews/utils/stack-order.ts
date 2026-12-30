// A stack's top is reviewed after its other layers: the lower ones hand claims up to it (brief.ts). When the top's turn
// comes while one of them is queued or running it waits, holding no slot, and is woken as the last of them ends.
import { errorText } from '@agentlab/platform/utils/text';
import { notStarted, run, stacksNow, verdictOf } from './batch.ts';
import { show } from './card.ts';
import { log, save } from './host.ts';
import { transition } from './lifecycle.ts';
import { app } from './lookup.ts';
import * as pulls from './pulls.ts';
import { jobState, promote } from './queue.ts';
import type { ReviewEntry } from './shapes.ts';

// Its repository and PR number.
function prOf(e: ReviewEntry): [string, number] {
  const id = e.id ?? '';
  const at = id.lastIndexOf('#');
  return [id.slice(0, at), Number(id.slice(at + 1))];
}

// Whether a layer under e has a review queued or running. One that failed is not coming, and one that itself waits for
// its stack is not waited for (a reordered stack must not leave two waiting for each other).
async function pending(e: ReviewEntry): Promise<boolean> {
  const [repo] = prOf(e);
  const below = new Set((e.stack_below ?? []).map((n) => `${repo}#${n}`));
  // a stack review going through them queues one layer at a time: the next is still to come
  if (stacksNow().some((s) => below.has(s.current ?? ''))) return true;
  for (const x of run()) {
    if (x === e || !below.has(x.id ?? '') || verdictOf(x) || x.wait?.why === 'stack_layers') continue;
    if (!notStarted(x) || (await jobState(x)).state !== 'failed') return true;
  }
  return false;
}

// The stack as GitHub has it; a stack that can't be read leaves the order as asked.
async function read(e: ReviewEntry): Promise<number[]> {
  const a = app();
  if (!a) return [];
  try {
    return await pulls.layersBelow(a, ...prOf(e));
  } catch (error) {
    log.warn(`${e.id}: its stack can't be read, reviewed in the order asked (${errorText(error)})`);
    return [];
  }
}

// Asked as e's turn comes: whether it is its stack's top and must wait. The stack is read once, and only when another
// review of the repository is queued or running.
export async function layersToCome(e: ReviewEntry): Promise<boolean> {
  if (e.stack_below === undefined) {
    const [repo] = prOf(e);
    if (!run().some((x) => x !== e && !verdictOf(x) && prOf(x)[0] === repo)) return false;
    e.stack_below = await read(e);
    save();
  }
  return pending(e);
}

let waking: Promise<void> = Promise.resolve();

// Each waiting top with no layer left to come goes back in line, in the place it was asked in. One look at a time, so
// whoever asks while one is under way hears back only once its tops are in line.
export function wakeStackTops(): Promise<void> {
  const next = waking.then(wake);
  waking = next.catch(() => undefined);
  return next;
}

async function wake(): Promise<void> {
  let woke = false;
  for (const e of run()) {
    if (e.task || e.state !== 'waiting' || e.wait?.why !== 'stack_layers' || (await pending(e))) continue;
    transition(e, 'requested');
    await promote(e);
    woke = true;
  }
  if (!woke) return;
  save();
  await show();
}
