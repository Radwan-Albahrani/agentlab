// The review guard's refusals (the hook in the agent's review chats), recorded in the review's trace: the agent keeps the
// latest few of each chat and says them in the chat's snapshot, the companion records each once.
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import type { Task } from '@/features/tasks/index.ts';
import { run } from './batch.ts';
import { machine, reviewOf, save, taskOf } from './host.ts';
import { now } from './lookup.ts';
import { record } from './record.ts';

// A refusal comes from a chat at work: a review that ended is looked at this long more, for the ones of its last turn.
const LAST_LOOK_MS = MINUTE_MS;

export async function recordRefusals(): Promise<void> {
  const at = now();
  const looked: [string, Task][] = [];
  for (const e of run()) {
    const task = e.task ? taskOf(e.task) : undefined;
    if (!e.task || !task?.thread) continue;
    if (e.ended && at - e.ended > LAST_LOOK_MS && !machine.running(task)) continue;
    looked.push([e.task, task]);
  }
  if (!looked.length) return;
  await t3.batched(
    looked.map(([, task]): [string, string] => [task.thread, task.seen]),
    () => Promise.all(looked.map(([k, task]) => recordOf(k, task))),
  );
}

async function recordOf(k: string, task: Task): Promise<void> {
  const r = reviewOf(task);
  let seen: Awaited<ReturnType<typeof t3.snapshot>>;
  try {
    seen = await t3.snapshot(task.thread, task.seen);
  } catch {
    return; // the agent can't be read now: looked at again on the next pass
  }
  const fresh = (seen.refusals ?? []).filter(([at]) => at > (r.refused ?? 0));
  for (const [at, why] of fresh) {
    record(k, 'guard_refused', 'The review guard refused a call', {
      actor: 'review guard',
      outcome: why,
      ok: false,
      at,
      data: { at },
    });
  }
  if (fresh.length) {
    r.refused = Math.max(...fresh.map(([at]) => at));
    save();
  }
}
