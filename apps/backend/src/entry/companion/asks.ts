// The hub's asks (contracts' hubCompanion.ask): each is an `ask` job on the asks queue, its id the hub's, so an ask the
// hub sends again is taken once; a task ask starts the agent in the owner's DM with the companion.
import { readdirSync, readFileSync } from 'node:fs';
import { Effect } from 'effect';
import { rm } from '@agentlab/platform/files/fs';
import { prUrl } from '@agentlab/core/pull-rules';
import { join } from 'node:path';
import { HubAsk } from '@agentlab/core/hub-companion';
import { defineJob, handle } from '@agentlab/platform/queue';
import type { Job } from 'bullmq';
import { z } from 'zod';
import { cases } from '@/features/cases/index.ts';
import { chat } from '@/features/channels/index.ts';
import { COMP, log } from './config.ts';
import { notices } from '@/features/outbox/index.ts';
import { polls } from '@/features/posts/index.ts';
import { bridgeClient as t3, projects } from '@/features/chats/index.ts';
import * as publish from './publish.ts';
import { reviewing as reviews } from '@/features/reviews/index.ts';
import {
  decisions,
  jobs,
  key,
  machine,
  newTask,
  prompts,
  state,
  taskChat,
  taskName,
  tasking as tasks,
} from '@/features/tasks/index.ts';
import { firstSentence, quote } from '@agentlab/platform/chat/text';

type TaskAsk = Extract<HubAsk, { type: 'task' }>;

const AskData = z.object({
  id: z.string(), // the hub's id
  ask: HubAsk,
  head: z.string().optional(), // a task ask: its head message in the owner's DM, once posted
});
type AskData = z.infer<typeof AskData>;

const ASKS_QUEUE = 'asks'; // what the hub asks (contracts' hubCompanion.ask)

export const askJob = defineJob({
  queue: ASKS_QUEUE,
  name: 'ask',
  schema: AskData,
  title: (d) => askTitle(d.ask),
  link: (d) =>
    d.ask.type === 'review'
      ? { label: `${d.ask.repo}#${d.ask.number}`, href: prUrl(d.ask) }
      : d.ask.type === 'remirror'
        ? taskChat(d.ask.task)
        : undefined,
});

// What the hub asked, in words.
function askTitle(ask: HubAsk): string {
  switch (ask.type) {
    case 'task':
      return `From the hub: ${firstSentence(ask.text, 60)}`;
    case 'decide':
      return ask.approve ? 'Pass on your approval' : 'Pass on your refusal';
    case 'change':
      return 'Pass on your change to a decision';
    case 'poll':
      return 'Change a poll';
    case 'pulls':
      return 'Refresh the PR list';
    case 'channels':
      return 'Refresh the channel list';
    case 'review':
      return `Review ${ask.repo}#${ask.number}`;
    case 'remirror':
      return `Copy ${taskName(ask.task)} to the chat app again`;
    case 'test':
      return `Send a test message on ${ask.app}`;
    case 'stop':
      return `Stop ${taskName(ask.task)}`;
  }
}

// The job id of the hub's ask `id` (BullMQ refuses ':' and an id that is a whole number, which the hub's own job ids are).
export function jobId(id: string): string {
  return `ask-${id.replaceAll(':', '-')}`;
}

// Take the hub's ask: queued once per id, answered at once (the API's handler).
export async function take(id: string, ask: HubAsk): Promise<void> {
  await jobs.enqueue(askJob, { id, ask }, { jobId: jobId(id) });
}

async function run(data: AskData, job: Job): Promise<void> {
  const { ask } = data;
  switch (ask.type) {
    case 'task':
      await start(ask, data, job);
      return;
    case 'poll':
      await polls.change(ask);
      return;
    case 'pulls':
      await refreshPulls();
      return;
    case 'channels':
      await refreshChannels();
      return;
    case 'remirror':
      await remirror(ask.task);
      return;
    case 'stop':
      await stop(ask.task);
      return;
    case 'decide':
      await decide(ask.decision, ask.approve);
      return;
    case 'change':
      await change(ask.decision, ask.text);
      return;
    case 'test':
      await notices.test(ask.app);
      return;
    case 'review': {
      const problem = await reviews.request(ask.repo, ask.number);
      if (problem) {
        COMP.event('failed', `Could not review ${ask.repo}#${ask.number}`, { detail: problem, ok: false });
      }
      return;
    }
    default:
      ask satisfies never;
  }
}

jobs.register(handle(askJob, run));

// Copy a case's thread again under a new head; its old copy thread is deleted as it goes.
export async function remirror(k: string): Promise<void> {
  const task = state.tasks[k];
  const done = task ? await cases.rebuildCopy(task) : false;
  COMP.event('settings', done ? 'Case copied again' : 'Case not copied again', { detail: k, ok: done });
}

// The owner's Stop from the hub, shown at once; a stop T3 does not show settled is logged as failed and the task goes on.
export async function stop(k: string): Promise<void> {
  const task = state.tasks[k];
  if (!task) return;
  const why = await tasks.stopByOwner(task);
  if (why) COMP.event('failed', `Could not stop: ${task.title || ''}`, { task: k, detail: why, ok: false });
  await publish.now();
}

// Re-read open pull requests and publish them at once.
export async function refreshPulls(): Promise<void> {
  await reviews.refresh();
  await publish.now();
}

// The owner's yes or no from the hub, run like the chat app's button, then shown at once.
export async function decide(decision: string, approve: boolean): Promise<void> {
  if (!decision) return;
  await decisions.answer(decision, approve);
  await publish.now();
}

// The owner's one-line change from the hub instead of a yes or no, sent back to be redone, then shown at once.
export async function change(decision: string, text: string): Promise<void> {
  if (!decision) return;
  await decisions.change(decision, text);
  await publish.now();
}

// Re-read the chat app's channels (a hub search found none: maybe one it was just invited to) and publish at once.
export async function refreshChannels(): Promise<void> {
  await chat.forgetChannels(); // read again before publishing, so the hub sees the channel it was just invited to
  await publish.now();
}

// Is this the job's last try (BullMQ retries it otherwise)?
function lastTry(job: Job): boolean {
  return job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
}

// A task from the hub: its head in the owner's DM (posted once: kept in the job's data), then its chat in T3 (the job
// id as requestId, so a retry gets the chat the first try opened). T3 not answering is retried; the last try says so.
export async function start(ask: TaskAsk, data: AskData, job: Job): Promise<void> {
  const text = ask.text.trim().slice(0, 4000);
  if (!text) return;
  const channel = ask.channel;
  const where = channel ? chat.channelRef(channel) : 'a channel the agent picks';
  const dm = notices.dm(channel || null); // in the app it posts to, else home
  const owner = chat.owner(dm);
  const whereTo = await projects.route('ask', text, '', '', chat.featureOn(chat.keyOf(dm), 'route_by_name'));
  // off on the hub, unless a routing rule says this work always waits for the owner
  const work = notices.about(dm, 'post', null, whereTo.project, text);
  const review = ask.review || notices.needsApproval(work);
  let head = data.head ?? '';
  if (!head) {
    const [thread] = await chat.startThread(
      dm,
      `From the hub: ${firstSentence(text, 60)}`,
      `From the hub: ${firstSentence(text, 120)}`,
      {
        md: `:inbox_tray: **From the hub** · for ${where}\n${quote(text)}`,
        note: `Working on it. ${review ? 'You see the post here before it goes out.' : 'It goes out without asking you.'}`,
      },
    );
    head = thread ?? '';
    if (!head) {
      COMP.event('failed', `Could not take: ${firstSentence(text, 80)}`, {
        detail: `${chat.appName(dm)} refused the DM`,
        ok: false,
      });
      return;
    }
    await job.updateData({ ...data, head } satisfies AskData);
  }
  if (key(dm, head) in state.tasks) return; // taken on an earlier try
  const title = firstSentence(text, 70).replace(/\.+$/, '');
  const folder = `ask-${head.replaceAll('.', '')}`;
  const member = chat.channels().filter((c) => c.member);
  let prompt = prompts.hubAsk(text, chat.name(owner), channel, member, folder, review, polls.forPrompt());
  prompt += tasks.instructionsFor(dm, work);
  const [tid, err] = await t3.startThread(whereTo.project, title, prompt, job.id ?? jobId(data.id));
  if (!tid) {
    if (!lastTry(job)) throw new Error(`could not start: ${err}`);
    await chat.post(dm, head, `Couldn't start: ${err}`, { md: `:warning: I couldn't start on it: ${err}` });
    COMP.event('failed', `Could not start: ${title}`, { task: key(dm, head), detail: err, ok: false });
    return;
  }
  const t = newTask(dm, head, tid, title, folder, head, await tasks.postLine(dm, head, tasks.THINKING), whereTo, {
    preview: review,
    audit: tasks.audit(owner, 'from the hub'),
    party: machine.partyOf(null, null, owner),
  });
  machine.beginTurn(t, 'owner', 'thread');
  log.info('ask started', tid);
  COMP.event('started', title, { task: key(dm, head), detail: 'from the hub' });
}

// The Python companion's asks the hub left in <data>/asks/<id>.json and nobody took yet (a type-less one is a task),
// queued once each as the hub's asks are now; each file is removed once queued (one it cannot read too, logged).
export async function migrateAsks(dir: string = join(COMP.dir, 'asks')): Promise<number> {
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith('.json')) // a half-written .tmp is not an ask
      .sort();
  } catch {
    return 0;
  }
  let queued = 0;
  for (const name of names) {
    const path = join(dir, name);
    const id = `python-${name.slice(0, -'.json'.length)}`;
    let ask: HubAsk;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      const { at: _at, ...rest } = raw;
      const shaped = 'type' in rest ? rest : { type: 'task', channel: '', ...rest, review: rest['review'] !== false };
      ask = HubAsk.parse(shaped);
    } catch (error) {
      COMP.event('failed', `Could not read the hub ask ${name}`, { detail: String(error), ok: false });
      await Effect.runPromise(rm(path, { force: true }));
      continue;
    }
    await take(id, ask); // a queue that can't take it fails the step: the file stays for the next start
    queued++;
    await Effect.runPromise(rm(path, { force: true }));
  }
  return queued;
}
