// Words for a T3 chat the companion only sends messages for (lifecycle.fromT3): a person's answer or the owner's
// change. They go into the chat as they are, with no turn followed and nothing posted about it.
import { defineJob, handle } from '@agentlab/platform/queue';
import { z } from 'zod';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { log } from './host.ts';
import * as jobs from './runner.ts';
import type { Task } from './shapes.ts';
import { keyOf, taskOf } from './state.ts';
import { TURNS_QUEUE } from './turn-data.ts';

const relayJob = defineJob({
  queue: TURNS_QUEUE,
  name: 'relay',
  schema: z.object({ task: z.string(), text: z.string() }),
  title: () => 'Pass words on to a T3 chat',
});

jobs.register(
  handle(relayJob, async (d) => {
    const thread = taskOf(d.task)?.thread;
    if (!thread) return;
    const state = (await t3.states([thread]))[thread];
    if (!state || state.closed) {
      log.info('the chat that sent the message is closed; its answer stays in the chat app', thread);
      return;
    }
    const res = await t3.send(thread, d.text);
    if (!res.ok && !res.refused) throw new Error(t3.replyText(res) || 'T3 did not take it');
  }),
);

// `ref` tells two of them apart: the same one is passed on once.
export async function relay(task: Task, text: string, ref: string): Promise<void> {
  const k = keyOf(task);
  await jobs.enqueue(relayJob, { task: k, text }, { jobId: `relay-${k}-${ref.replace(/[^\w-]/g, '-')}` });
}
