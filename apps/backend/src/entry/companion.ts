// Start-up: the migration from the Python companion (first start only), the chat apps' transports with every handler,
// the queue's workers and schedules, the hub's API, then the sensing pass: each time a followed chat changes (the agent
// says so; at least every IDLE seconds) each followed task's outbox and turn, reviews, polls, drafts and requests are
// looked at; what they decide to do runs as jobs. What changed is written when the work that changed it ends (flush.ts).
import { Effect, Layer } from 'effect';
import { mkdir } from '@agentlab/platform/files/fs';
import { runMain } from '@agentlab/platform/io/main';
import { every } from '@agentlab/platform/io/time';
import { connection, defineJob, handle, recoverStalled, stopWorkers } from '@agentlab/platform/queue';
import type { Worker } from 'bullmq';
import { z } from 'zod';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { chat, remotes as channels } from '@/features/channels/index.ts';
import {
  AGENT,
  API_PORT,
  BEAT,
  BRIDGE,
  COMP,
  DATA,
  FILES,
  IDLE,
  NAME,
  SLOW_POLL,
  log,
  mode,
  owner,
} from './companion/config.ts';
import { migrate } from '@/core/migrate/companion.ts';
import { mirror, requests } from '@/features/cases/index.ts';
import { outbox } from '@/features/outbox/index.ts';
import { drafts, polls } from '@/features/posts/index.ts';
import * as publish from './companion/publish.ts';
import { handing as handovers, reviewing as reviews } from '@/features/reviews/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { decisions, guarded, jobs, machine, save, state, tasking as tasks, writeWith } from '@/features/tasks/index.ts';
import { watchChat as watches } from '@/features/watches/index.ts';
import { useHosts, useReviews, wire } from '@/entry/companion/wiring.ts';

// One pass's clock: seconds per step (the tasks' steps summed) and the slowest task, so a slow pass says where its
// time went.
export class Pass {
  readonly took = new Map<string, number>();
  tasks = 0;
  slowest: [string, number] = ['', 0];

  async step(name: string, fn: () => unknown, label = ''): Promise<number> {
    const began = performance.now();
    // an agent away for a restart is no failure: the next pass tries again (t3.restarting says it once, at info)
    await guarded(label || name, fn);
    const took = (performance.now() - began) / 1000;
    this.took.set(name, (this.took.get(name) ?? 0) + took);
    return took;
  }

  task(key: string, took: number): void {
    this.tasks += 1;
    if (took > this.slowest[1]) this.slowest = [key, took];
  }

  // The steps of a tenth of a second or more, slowest first.
  summary(): string {
    const [k, worst] = this.slowest;
    return [...this.took]
      .filter(([, t]) => t >= 0.1)
      .sort((a, b) => b[1] - a[1])
      .map(([n, t]) => `${n} ${t.toFixed(1)} s${n === 'tasks' ? ` (slowest ${k}: ${worst.toFixed(1)} s)` : ''}`)
      .join(', ');
  }
}

// The chats of the running followed tasks, as [thread, since].
function runningChats(): [string, string][] {
  const now = Date.now() / 1000;
  return Object.values(state.tasks)
    .filter((task) => tasks.followed(task, now) && task.thread && machine.running(task))
    .map((task): [string, string] => [task.thread, task.seen]);
}

// One pass: each followed task's outbox (before its turn) and turn, then reviews, polls, requests, drafts.
export async function pollOnce(): Promise<Pass> {
  const p = new Pass();
  const now = Date.now() / 1000;
  const followed = Object.entries(state.tasks).filter(([, task]) => tasks.followed(task, now));
  // the running chats' reads, all at once by the agent: a slow disk never stalls the event loop
  await p.step('read', () => t3.prefetch(runningChats()));
  try {
    for (const [k, task] of followed) {
      let took = await p.step('tasks', () => outbox.tick(task), `outbox ${task.thread}`);
      took += await p.step('tasks', () => tasks.tick(task), `tick ${task.thread}`);
      took += await p.step('tasks', () => tasks.watchLine(task, now), `line ${task.thread}`);
      p.task(k, took);
      await new Promise((resolve) => setImmediate(resolve)); // Slack's socket and the chat apps' events get their turn
    }
  } finally {
    t3.forgetBatch();
  }
  await p.step('reviews', () => reviews.tick());
  await p.step('evidence', () => reviews.pruneTick());
  await p.step('polls', () => polls.tick());
  await p.step('requests', requests.pendingTick);
  await p.step('invites', requests.inviteTick);
  await p.step('drafts', () => drafts.tickDue());
  await p.step('policies', () => channels.tellPolicies());
  return p;
}

// Save the tasks and publish what the hub shows: what changed since the last write (state's and publish's own diffs).
async function write(): Promise<void> {
  save();
  await publish.now();
}

async function poll(): Promise<never> {
  for (;;) {
    await t3.waitChange(runningChats(), IDLE);
    const began = performance.now();
    const p = await pollOnce();
    const took = (performance.now() - began) / 1000;
    if (took > SLOW_POLL) {
      // every answer waits for the pass that sees its turn end
      const n = Object.keys(state.tasks).length;
      log.info(`slow poll: ${took.toFixed(1)} s for ${p.tasks} of ${n} tasks: ${p.summary()}`);
    }
  }
}

// The periodic work that isn't the pass: each a scheduler on the poll queue, so it runs while the companion is up and
// a run it missed while down runs once when it is back.
export const SCHEDULES = {
  // the hub's PR list never waits on GitHub
  pulls: { every: reviews.PULLS_EVERY, run: () => reviews.refreshPulls(), title: 'Refresh the PR list from GitHub' },
  mirrors: {
    every: mirror.SWEEP_EVERY,
    run: () => mirror.sweep(),
    title: "Catch chat changes the apps' events missed",
  },
  // a hand-over is rare and the agent waits minutes for it to be picked up: once a minute is soon enough
  handovers: { every: 60, run: () => handovers.tick(), title: 'Pick up PRs Docket cards hand over' },
  // a watch's hit or fix waits on the owner: soon, but the agent holds the notice until it is taken
  watches: { every: watches.NOTICES_EVERY, run: () => watches.tick(), title: "Post the agent's PR watch notices" },
} as const;
type Schedule = keyof typeof SCHEDULES;

const POLL_QUEUE = 'poll'; // the periodic schedulers

export const scheduled = defineJob({
  queue: POLL_QUEUE,
  name: 'scheduled',
  schema: z.object({ step: z.enum(Object.keys(SCHEDULES) as [Schedule, ...Schedule[]]) }),
  title: (d) => SCHEDULES[d.step].title,
  options: { attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 50 } }, // the next run is the retry
});
jobs.register(handle(scheduled, async ({ step }) => SCHEDULES[step].run()));

async function schedule(): Promise<void> {
  const q = jobs.queue(POLL_QUEUE);
  for (const [step, s] of Object.entries(SCHEDULES)) {
    await q.upsertJobScheduler(
      `every-${step}`,
      { every: s.every * 1000 },
      { name: scheduled.name, data: { step }, opts: scheduled.options },
    );
  }
}

// Say on the hub what a chat app's setup lacks (Slack: scopes its manifest asks for): messages go unseen.
async function checkSetup(): Promise<void> {
  if (!chat.KEYS.length) {
    log.info('not configured: no chat app is attached to this companion');
    COMP.event('failed', 'Not configured: no chat app is attached', { detail: 'attach one on the hub', ok: false });
  }
  for (const [problem, fix] of await chat.checkSetup()) COMP.event('failed', problem, { detail: fix, ok: false });
}

const program = Effect.gen(function* companionProgram() {
  const http = yield* Http;
  useHosts(); // before the folders and the migration: both reach for the tasks and the outbox
  for (const d of [DATA, FILES, drafts.draftsFolder(), outbox.outboxFolder()]) yield* mkdir(d, { recursive: true });
  jobs.useQueues(connection());
  yield* Effect.promise(() => channels.learnSettings()); // which channel is home and which are off, before they plug in
  channels.plug(); // before the migration: what it carries over speaks through them
  useReviews(); // before the migration: it carries over the Python companion's queued reviews
  yield* Effect.promise(() => migrate());
  decisions.restore();
  machine.prepareAll(Object.values(state.tasks));
  log.info(
    `${NAME} for ${AGENT}: owner ${owner()}, bridge ${BRIDGE}, ${Object.keys(state.tasks).length} known threads, mode ${mode()}`,
  );
  yield* Effect.promise(() => chat.connect());
  yield* Effect.promise(() => channels.connected());
  yield* Effect.promise(() => wire());
  COMP.event('live', `${NAME} started`, { detail: `mode: ${mode()}` });
  yield* Effect.promise(() => checkSetup());
  // reviews: enough for the most "Reviews at a time" allows; the queue-wide limit (useSlots) is what holds them
  const workers: Worker[] = jobs.startWorkers({ reviews: 8 });
  yield* Effect.promise(() => reviews.useSlots());
  for (const q of jobs.queues()) {
    const ids = yield* Effect.promise(() => recoverStalled(q, reviews.resumable));
    if (ids.length) log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
  }
  yield* Effect.promise(() => schedule());
  const api = (yield* Effect.promise(() => import('./companion/api.ts'))).build();
  yield* http.serve(api, { host: '0.0.0.0', port: API_PORT });
  void guarded('case conversations', () => mirror.backfill());
  writeWith(write);
  // not through guarded: a write that ended with a write would never stop
  const beat = every(BEAT * 1000, () => {
    void write().catch((error: unknown) => {
      log.warn('heartbeat failed:', error);
    });
  });
  yield* Effect.forkScoped(Effect.promise(poll));
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      beat.cancel();
      writeWith(undefined);
      await api.close();
      await stopWorkers(workers); // a review's job goes back in line and follows the same chat after the restart
      await jobs.closeQueues();
      await channels.close();
      await chat.close();
    }),
  );
  yield* Effect.sync(() => {
    channels.listen();
  });
  yield* Effect.promise(() => chat.serve());
  return yield* Effect.never;
});

if (import.meta.main) {
  // `Log` starts the wide events of its T3 calls
  runMain(Effect.scoped(program).pipe(Effect.provide(Layer.mergeAll(Log.layer('companion'), Http.layer))));
}
