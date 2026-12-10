// The Accounts app's parts wired together: its database, its queues and workers, the Docket link and what the
// service may ask of this agent.
import type { ConnectionOptions, Queue, Worker } from 'bullmq';
import { Effect } from 'effect';
import { every } from '@agentlab/platform/io/time';
import { toMs } from '@agentlab/platform/utils/time';
import type { Handlers } from '@agentlab/platform/rpc/link';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { HALT_CHECK_MS, STALL_S } from '@agentlab/core/docket-model';
import { add, delayUntil, handle, type JobDef, queueOf, workerOf } from '@agentlab/platform/queue';
import type { z } from 'zod';
import { askRung } from '@agentlab/platform/review/triage';
import { realChats, type Chats } from '@/features/chats/index.ts';
import { records as companions } from '@/features/companions/index.ts';
import type { Ctx } from '@/entry/accounts/ctx.ts';
import type { Db } from '@/core/database.ts';
import type { DocketLink, SERVED, ToDocket } from '@/features/agent-link/index.ts';
import { HALT_RETRY_S, NotWaiting, PICKUP_S, type PipelineDeps } from '@/features/runs/index.ts';
import type { Mention, MentionHostApi } from '@/features/mentions/index.ts';
import type { Workspace } from '@/features/workspace/index.ts';
import {
  CODE_INDEX,
  codeIndex,
  CodeIndexJobs,
  codeIndexNightly,
  due,
  enqueue,
  runIndex,
} from '@/features/code-index/index.ts';
import { usagePing } from '@/features/keepalive/index.ts';
import { keepaliveOf, type Keepalive } from '@/entry/accounts/keepalive.ts';
import {
  docketEffects,
  docketReport,
  docketTick,
  mentionRun,
  pipelineStall,
  pipelineStep,
  release,
} from '@/entry/accounts/queue.ts';
import { AGENT, DOCKET } from '@/core/queue.ts';
import { postpone, resume, SCAN_MS } from '@/features/waits/index.ts';
import {
  agentLinkOf,
  appFeaturesOf,
  featuresOf,
  mentionsOf,
  runsOf,
  watchesOf,
  watchPartsOf,
  workspaceOf,
  type AppFeatures,
  type Features,
  type MentionsShape,
  type RunsShape,
} from './layers.ts';
import { shQuote } from '@/core/shell.ts';
import type { SignIns } from '@/features/sign-ins/index.ts';
import { bullJobs, LOOK, watchWorkers, WATCH, specOf } from '@/features/watches/index.ts';
import type { watchEngine } from '@/features/watches/index.ts';
import { realWatchChats } from '@/entry/accounts/watch-chats.ts';

export interface Agent {
  ctx: Ctx;
  db: Db;
  signIns: SignIns;
  features: Features; // the features shaped as Effect services (src/features)
  app: AppFeatures; // the agent's own settings, sign-ins, connectors, code index, pairing and card
  keepalive: Keepalive; // the usage window pings (src/features/keepalive)
  link: DocketLink;
  agentQueue: Queue;
  docketQueue: Queue;
  indexQueue: Queue;
  watchQueue: Queue;
  lookQueue: Queue; // the watch's looks into claims, on their own lane
  watch: watchEngine.WatchDeps;
  watches: ReturnType<typeof watchesOf>; // the watches' service and routes (src/features/watches)
  pipeline: PipelineDeps;
  runs: RunsShape; // what the agent does for a Docket run (src/features/runs)
  mentions: MentionsShape; // a companion's @mention runs (src/features/mentions)
  stop(): void; // the service stops: pipeline steps, mention runs and watch steps waiting on their chats let go
}

const POOL_LOOK_S = 30; // how long one read of the pool's usage serves
const STEP_SLOTS = 16; // the Docket worker's concurrency: steps and mentions running at once

// What the Docket service knows of this agent's companions, its own chats' tools and its workspace's repositories.
export async function tellCompanions(ctx: Ctx, client: ToDocket, workspace: Workspace): Promise<void> {
  await client.companions({
    own: companions.ownTools(ctx),
    repos: await workspace.repos(),
    companions: companions
      .list(ctx)
      .map((c) => ({ handle: c.handle, displayName: c.name, tools: c.tools, bot: c.container })),
  });
}

export function agentOf(ctx: Ctx, db: Db, connection: ConnectionOptions, chats: Chats = realChats(ctx)): Agent {
  const agentQueue = queueOf(AGENT, connection);
  const docketQueue = queueOf(DOCKET, connection);
  const indexQueue = queueOf(CODE_INDEX, connection);
  const watchQueue = queueOf(WATCH, connection);
  const lookQueue = queueOf(LOOK, connection);
  const app = appFeaturesOf(ctx, indexQueue);
  const features = featuresOf(db, agentQueue, ctx.t3.client(), {
    models: ctx.paths.modelSettings,
    agent: ctx.paths.settings,
    notes: ctx.paths.modelTiers,
    refreshNotes: async () => {
      const r = await ctx.sh.run(`agent-config notes ${shQuote(ctx.env.agentId)}`);
      if (r.code) ctx.log.warn('the agent notes were not updated:', r.out.slice(0, 200));
    },
  });
  const workspace = workspaceOf(ctx.env.workspace, ctx.sh).plain;
  const link = agentLinkOf(ctx, async (client) => {
    await tellCompanions(ctx, client, workspace);
    // reports held while it was down
    for (const p of await Effect.runPromise(runs.pending)) if (p.lane === 'link') await pipe.drain(p.runId, 'link');
    // runs that ended before Docket knew what they can go back to
    await Effect.runPromise(runs.reportResumables).catch(() => undefined);
  });
  let poolSeen: [number, number | undefined] | undefined; // when the pool was last read, and when it frees Claude
  const poolFreeAt = async () => {
    if (poolSeen && ctx.now() - poolSeen[0] < POOL_LOOK_S) return poolSeen[1];
    const at = await Effect.runPromise(app.signIns.pool.freeAt);
    poolSeen = [ctx.now(), at];
    return at;
  };
  // a chat a usage limit stopped (its resume waits), or every pooled Claude account at its limit
  const pausedUntil = async () => {
    const waited = await Effect.runPromise(features.waits.pausedUntil(toMs(ctx.now())));
    const held = [waited === undefined ? undefined : waited / 1000, await poolFreeAt()].filter((t) => t !== undefined);
    return held.length ? Math.min(...held) : undefined;
  };
  let reports = 0; // a mention's reports, for their job ids
  const stopping = new AbortController();
  // its Docket card, for people reading a run's jobs
  const cardOf = (runId: string) => Effect.runPromise(runs.card(runId));
  const pipe: PipelineDeps = {
    ctx,
    db,
    chats,
    gh: async (args) => {
      const r = await ctx.sh.exec(['gh', ...args], { cwd: ctx.env.workspace, timeoutMs: 120_000 });
      return { code: r.code, out: (r.stdout || r.stderr).trim() };
    },
    kick: async (runId, delayMs = 0) =>
      schedule(docketQueue, docketTick, `tick-${safe(runId)}`, { runId, ...(await cardOf(runId)) }, delayMs),
    drain: async (runId, lane, delayMs = 0) =>
      schedule(
        docketQueue,
        docketEffects,
        `fx-${safe(runId)}-${lane}`,
        { runId, lane, ...(await cardOf(runId)) },
        delayMs,
      ),
    link: () => link.client,
    role: (handle) => roleOf(ctx, handle),
    hasBot: () => companions.hasBot(ctx),
    pausedUntil,
    workspace,
    ask: async (prompt) => {
      const r = await Effect.runPromise(app.chatsTriage.triage(prompt));
      return r.ok ? r.text : '';
    },
    rung: (prompt, rung) =>
      askRung((p, tier, effort) => Effect.runPromise(app.chatsTriage.triage(p, tier, effort)), prompt, rung),
    modelSettings: () => ctx.t3.modelSettings(),
    pollMs: 5000,
    pickupS: PICKUP_S,
    companionWaitS: 3 * 3600,
    stallS: STALL_S,
  };
  const runs = runsOf(pipe);
  const ment: MentionHostApi = {
    ctx,
    chats,
    owners: features.chats,
    companions,
    pausedUntil,
    report: async (mentionId, state, extra) => {
      reports += 1;
      const data = { kind: 'mention' as const, mentionId, state, ...extra };
      await add(docketQueue, docketReport, data, { jobId: `mention-${safe(mentionId)}-${state}-${reports}` });
    },
    mcp: async (thread, companion, message) => {
      const client = link.client;
      if (!client) throw new Error('Docket is not linked to this agent right now');
      return (await client.mcp({ thread, ...(companion ? { companion } : {}), message })).message;
    },
    stopping: async (m) => {
      await add(docketQueue, mentionRun, m, { jobId: `mention-${safe(m.mentionId)}-stop` });
    },
    pollMs: 5000,
    checkMs: HALT_CHECK_MS,
    retryMs: HALT_RETRY_S * 1000,
    stopped: stopping.signal,
  };
  const { repo, files, mcp } = watchPartsOf(db, (server) => specOf(ctx, server));
  const watch: watchEngine.WatchDeps = {
    ctx,
    repo,
    files,
    chats,
    t3: realWatchChats(ctx),
    mcp,
    gh: (args) => pipe.gh(args),
    jobs: bullJobs({ [WATCH]: watchQueue, [LOOK]: lookQueue }),
    workspace,
    hasBot: () => companions.hasBot(ctx),
    pausedUntil,
    pollMs: 5000,
    stopped: stopping.signal,
  };
  const agent: Agent = {
    ctx,
    db,
    signIns: app.signIns.signIns,
    features,
    app,
    keepalive: keepaliveOf(ctx, app, agentQueue),
    link,
    agentQueue,
    docketQueue,
    indexQueue,
    watchQueue,
    lookQueue,
    watch,
    watches: watchesOf(db, watch),
    pipeline: pipe,
    runs,
    mentions: mentionsOf(db, ment),
    stop: () => {
      stopping.abort();
    },
  };
  link.handlers = docketHandlers(agent);
  return agent;
}

// BullMQ refuses ':' in a job id.
export function safe(id: string): string {
  return id.replaceAll(':', '_');
}

export function docketHandlers(a: Agent): Handlers<typeof SERVED> {
  const refused = (error: unknown): never => {
    if (error instanceof NotWaiting) throw refuse(409, error.why);
    throw error;
  };
  return {
    hello: () => Promise.resolve({ agent: a.ctx.env.agentId }),
    runMention: async (input) => {
      if (!a.mentions.fromOwner(input.comment.by)) throw refuse(403, "only this agent's owner starts its companions");
      await Effect.runPromise(a.mentions.dispatched(input));
      await add(a.docketQueue, mentionRun, input, { jobId: `mention-${safe(input.mentionId)}` });
      return { ok: true as const };
    },
    startRun: async (input) => {
      await Effect.runPromise(a.runs.start(input));
      return { ok: true as const };
    },
    decide: async (input) => {
      await Effect.runPromise(a.runs.decide(input)).catch(refused);
      return { ok: true as const };
    },
    stopRun: async (input) => {
      await Effect.runPromise(a.runs.stop(input.runId, input.by));
      return { ok: true as const };
    },
    steer: async (input) => ({ taken: await Effect.runPromise(a.runs.steer(input.runId, input.text)) }),
  };
}

// When the job is cancelled, the T3 chat it drives (as it stands then) is interrupted.
export function stopChatOn(cancelled: AbortSignal, ctx: Ctx, chats: Chats, thread: () => string | undefined): void {
  cancelled.addEventListener('abort', () => {
    const t = thread();
    if (t)
      void chats.stop(t).catch((error: unknown) => {
        ctx.log.error(`a cancelled job's chat ${t} could not be stopped:`, error);
      });
  });
}

// A run's tick or effects job asked for again while it ran (kicked) runs once more at once; else at `at`, if anything.
async function again(id: string | undefined, at: number | undefined, why: string): Promise<void> {
  if (id && kicked.delete(id)) await delayUntil(Date.now(), why);
  else if (at !== undefined) await delayUntil(at, why);
}

const kicked = new Set<string>();

// One job per run (and lane) under its id: a kick brings a delayed one forward, marks a running one to run again, and
// adds one that is not there (or is done).
export async function schedule<S extends z.ZodType>(
  queue: Queue,
  def: JobDef<S>,
  id: string,
  data: z.input<S>,
  delayMs: number,
): Promise<void> {
  const job = await queue.getJob(id);
  const state = job ? await job.getState() : 'unknown';
  if (job && state === 'active') {
    if (delayMs === 0) kicked.add(id);
    return;
  }
  if (job && state === 'delayed') {
    if (delayMs === 0) await job.promote();
    else if (job.delay + job.timestamp > Date.now() + delayMs) await job.changeDelay(delayMs);
    return;
  }
  if (job && (state === 'waiting' || state === 'prioritized' || state === 'waiting-children')) return;
  if (job) await job.remove().catch(() => undefined); // done or failed: a fresh one takes its id
  await add(queue, def, data, { jobId: id, delay: delayMs });
}

export function workers(a: Agent, connection: ConnectionOptions): Worker[] {
  const { ctx } = a;
  const agentWorker = workerOf(
    AGENT,
    [
      handle(resume, (data, job) =>
        Effect.runPromise(a.features.waitsJobs.resume(data, () => postpone(job), toMs(ctx.now()))),
      ),
      handle(release, (data) => Effect.runPromise(a.app.chatsTriage.release(data.thread))),
      // pings, then delays itself to the next one (what it did is in its data); a switch turned off ends it
      handle(usagePing, async (data, job) => {
        const done = await Effect.runPromise(a.keepalive.jobs.ping(data));
        await job.updateData(done.data);
        if (done.next !== null) await delayUntil(done.next, 'the next ping');
      }),
    ],
    connection,
    { concurrency: 4 },
  );
  // long steps mostly wait on a chat; the Docket service paces runs (WIP), mentions wait for one of MAX_CHATS
  const docketWorker = workerOf(
    DOCKET,
    [
      handle(docketTick, async (data, job, cancelled) => {
        // cancelled by its owner: the run stops, as its card's Stop does
        cancelled.addEventListener('abort', () => {
          const by = String(cancelled.reason);
          void Effect.runPromise(a.runs.stop(data.runId, by)).catch(() => undefined);
        });
        const next = await Effect.runPromise(a.runs.tick(data.runId), { signal: cancelled });
        await again(job.id, next === undefined ? undefined : Date.now() + next, 'the next look');
      }),
      handle(docketEffects, async (data, job, cancelled) => {
        const due = await Effect.runPromise(a.runs.drain(data.runId, data.lane), { signal: cancelled });
        await again(job.id, due, 'its next try');
      }),
      handle(pipelineStep, (data) => a.pipeline.kick(data.runId)),
      handle(pipelineStall, (data) => a.pipeline.kick(data.runId)),
      handle(mentionRun, (data, job, cancelled) => {
        stopChatOn(cancelled, ctx, a.mentions.chats, () => (job.data as { thread?: string }).thread);
        // cancelled by its owner: its machine stops the chat in a job of its own, which sees T3 settle it
        cancelled.addEventListener('abort', () => {
          void Effect.runPromise(a.mentions.cancel(job.data as Mention, String(cancelled.reason))).catch(
            () => undefined,
          );
        });
        let kept = data;
        return Effect.runPromise(
          a.mentions.run(
            data,
            async (change) => {
              kept = { ...kept, ...change };
              await job.updateData(kept);
            },
            cancelled,
          ),
        );
      }),
      handle(docketReport, async (data) => {
        const client = a.link.client;
        if (!client) throw new Error('Docket is not linked to this agent right now');
        if (data.kind === 'stage') {
          const { kind: _kind, ...report } = data;
          await client.report(report);
        } else {
          const { kind: _kind, ...state } = data;
          await client.mention(state);
        }
      }),
    ],
    connection,
    { concurrency: STEP_SLOTS },
  );
  // one index at a time: each takes minutes of CPU and up to its memory ceiling (codeindex-job.ts)
  const indexWorker = workerOf(
    CODE_INDEX,
    [
      handle(codeIndex, (data, _job, cancelled) =>
        runIndex(ctx, data, cancelled, CodeIndexJobs.make().realRunner(ctx)),
      ),
      handle(codeIndexNightly, async () => {
        await enqueue(a.indexQueue, await due(ctx, true));
      }),
    ],
    connection,
    { concurrency: 1 },
  );
  for (const w of [agentWorker, docketWorker, indexWorker]) {
    w.on('failed', (job, error) => {
      ctx.log.warn(`job ${job?.name ?? '?'} ${job?.id ?? ''} failed (try ${job?.attemptsMade ?? 0}):`, error.message);
    });
    w.on('error', (error) => {
      ctx.log.error('queue worker:', error);
    });
  }
  return [agentWorker, docketWorker, indexWorker, ...watchWorkers(ctx, a.watch, connection)];
}

export function roleOf(ctx: Ctx, handle: string | undefined): ReturnType<PipelineDeps['role']> {
  const c = handle ? companions.find(ctx, handle) : undefined;
  return c ? { name: c.name, role: c.role, prompt: c.prompt } : undefined;
}

// After a start: each Docket run that is not over ticks, and each lane with effects pending drains (an upgrade from
// before the reconciler left none of its jobs; a crash may have lost a kick).
export async function docketSweep(a: Agent): Promise<void> {
  const d = a.pipeline;
  // a failed run may still be halting its chats
  for (const runId of await Effect.runPromise(a.runs.going)) await d.kick(runId);
  for (const p of await Effect.runPromise(a.runs.pending)) await d.drain(p.runId, p.lane);
}

// Each minute: a repository cloned into the workspace or removed from it reaches the Docket service.
export function reposLoop(a: Agent): () => void {
  let told = '';
  const tick = async () => {
    const client = a.link.client;
    if (!client) return;
    try {
      const now = JSON.stringify(await a.pipeline.workspace.repos());
      if (now === told) return;
      await tellCompanions(a.ctx, client, a.pipeline.workspace);
      told = now;
    } catch (error) {
      a.ctx.log.warn('telling Docket our repositories failed:', error);
    }
  };
  const timer = every(60_000, () => void tick());
  return () => {
    timer.cancel();
  };
}

// The models feature's follow, each minute: the tiers are resolved again when T3's settings or manifest changed, and
// the agent's instructions are rewritten when they differ from the last written.
export function modelsLoop(a: Agent): () => void {
  const tick = async () => {
    try {
      await Effect.runPromise(a.features.models.follow);
    } catch (error) {
      a.ctx.log.warn('following the model tiers failed:', error);
    }
  };
  void tick();
  const timer = every(60_000, () => void tick());
  return () => {
    timer.cancel();
  };
}

// The waits' scan, each minute: a wait and its delayed resume job per chat a usage limit stopped.
export function scanLoop(a: Agent): () => void {
  const tick = async () => {
    try {
      await Effect.runPromise(a.features.waits.scan(toMs(a.ctx.now())));
    } catch (error) {
      a.ctx.log.warn('the waits scan failed:', error);
    }
  };
  void tick();
  const timer = every(SCAN_MS, () => void tick());
  return () => {
    timer.cancel();
  };
}

// The usage window pings' jobs follow the switch and T3's providers, each minute.
export function keepaliveLoop(a: Agent): () => void {
  const tick = async () => {
    try {
      await Effect.runPromise(a.keepalive.service.follow);
    } catch (error) {
      a.ctx.log.warn('following the usage window pings failed:', error);
    }
  };
  void tick();
  const timer = every(60_000, () => void tick());
  return () => {
    timer.cancel();
  };
}
