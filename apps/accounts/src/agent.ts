// The Accounts app's parts wired together: its database, its queues and workers, the Docket link and what the
// service may ask of this agent.
import type { ConnectionOptions, Queue, Worker } from 'bullmq';
import { Effect } from 'effect';
import { toMs } from '@agentlab/platform/utils/time';
import type { Handlers } from '@agentlab/platform/rpc/link';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { HALT_CHECK_MS, STALL_S } from '@agentlab/core/docket-model';
import { add, delayUntil, handle, type JobDef, queueOf, workerOf } from '@agentlab/platform/queue';
import type { z } from 'zod';
import { askRung } from '@agentlab/platform/review/triage';
import { releaseWorktrees, triage } from './bridge.ts';
import { modelSettingsOf, t3Of } from './t3.ts';
import * as companions from './companions.ts';
import type { Ctx } from './ctx.ts';
import { runs, type RunsDb } from './db/index.ts';
import { realChats, type Chats } from './docket/chats.ts';
import { DocketLink, type SERVED, type ToDocket } from './docket/link.ts';
import * as mentions from './docket/mentions.ts';
import { drain, pendingRuns } from './docket/core/effects.ts';
import { NotWaiting } from './docket/core/errors.ts';
import * as owner from './docket/core/owner.ts';
import { tick } from './docket/core/reconcile.ts';
import { run as runDocket } from './docket/core/services.ts';
import { loadWith } from './docket/core/store.ts';
import * as pipeline from './docket/pipeline.ts';
import { realWorkspace, type Workspace } from './docket/repos.ts';
import { due, enqueue, runIndex } from './codeindex-job.ts';
import {
  AGENT,
  CODE_INDEX,
  codeIndex,
  codeIndexNightly,
  DOCKET,
  docketEffects,
  docketReport,
  docketTick,
  mentionRun,
  pipelineStall,
  pipelineStep,
  release,
} from './queue.ts';
import { postpone, resume, SCAN_MS } from './features/waits/index.ts';
import { featuresOf, type Features } from './layers.ts';
import { shQuote } from './shell.ts';
import * as pool from './pool.ts';
import { SignIns } from './signin.ts';
import { realWatchChats } from './watch/chats.ts';
import type * as watchEngine from './watch/engine.ts';
import { bullJobs, LOOK, watchWorkers, WATCH } from './watch/jobs.ts';
import { McpPool, specOf } from './watch/mcp.ts';

export interface Agent {
  ctx: Ctx;
  db: RunsDb;
  signIns: SignIns;
  features: Features; // the features shaped as Effect services (src/features)
  link: DocketLink;
  agentQueue: Queue;
  docketQueue: Queue;
  indexQueue: Queue;
  watchQueue: Queue;
  lookQueue: Queue; // the watch's looks into claims, on their own lane
  watch: watchEngine.WatchDeps;
  pipeline: pipeline.PipelineDeps;
  mentions: mentions.MentionDeps;
  stop(): void; // the service stops: pipeline steps, mention runs and watch steps waiting on their chats let go
}

const POOL_LOOK_S = 30; // how long one read of the pool's usage serves
const STEP_SLOTS = 16; // the Docket worker's concurrency: steps and mentions running at once

export function workspaceOf(ctx: Ctx): Workspace {
  return realWorkspace(ctx.env.workspace, ctx.sh);
}

// What the Docket service knows of this agent's companions, its own chats' tools and its workspace's repositories.
export async function tellCompanions(
  ctx: Ctx,
  client: ToDocket,
  workspace: Workspace = workspaceOf(ctx),
): Promise<void> {
  await client.companions({
    own: companions.ownTools(ctx),
    repos: await workspace.repos(),
    companions: companions
      .list(ctx)
      .map((c) => ({ handle: c.handle, displayName: c.name, tools: c.tools, bot: c.container })),
  });
}

export function agentOf(ctx: Ctx, db: RunsDb, connection: ConnectionOptions, chats: Chats = realChats(ctx)): Agent {
  const agentQueue = queueOf(AGENT, connection);
  const docketQueue = queueOf(DOCKET, connection);
  const indexQueue = queueOf(CODE_INDEX, connection);
  const watchQueue = queueOf(WATCH, connection);
  const lookQueue = queueOf(LOOK, connection);
  const features = featuresOf(db, agentQueue, t3Of(ctx), {
    models: ctx.paths.modelSettings,
    agent: ctx.paths.settings,
    notes: ctx.paths.modelTiers,
    refreshNotes: async () => {
      const r = await ctx.sh.run(`agent-config notes ${shQuote(ctx.env.agentId)}`);
      if (r.code) ctx.log.warn('the agent notes were not updated:', r.out.slice(0, 200));
    },
  });
  const workspace = workspaceOf(ctx);
  const link = new DocketLink(ctx, async (client) => {
    await tellCompanions(ctx, client, workspace);
    for (const p of pendingRuns(pipe)) if (p.lane === 'link') await pipe.drain(p.runId, 'link'); // reports held while it was down
    // runs that ended before Docket knew what they can go back to
    await runDocket(pipe, 'resumables', {}, owner.reportResumables()).catch(() => undefined);
  });
  let poolSeen: [number, number | undefined] | undefined; // when the pool was last read, and when it frees Claude
  const poolFreeAt = async () => {
    if (poolSeen && ctx.now() - poolSeen[0] < POOL_LOOK_S) return poolSeen[1];
    const at = await pool.freeAt(ctx);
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
  const cardOf = (runId: string) => {
    const issue = loadWith(pipe, runId)?.dispatch.issue;
    return { card: issue?.identifier ?? '', cardUrl: issue?.url ?? '' };
  };
  const pipe: pipeline.PipelineDeps = {
    ctx,
    db,
    chats,
    gh: async (args) => {
      const r = await ctx.sh.exec(['gh', ...args], { cwd: ctx.env.workspace, timeoutMs: 120_000 });
      return { code: r.code, out: (r.stdout || r.stderr).trim() };
    },
    kick: (runId, delayMs = 0) =>
      schedule(docketQueue, docketTick, `tick-${safe(runId)}`, { runId, ...cardOf(runId) }, delayMs),
    drain: (runId, lane, delayMs = 0) =>
      schedule(docketQueue, docketEffects, `fx-${safe(runId)}-${lane}`, { runId, lane, ...cardOf(runId) }, delayMs),
    link: () => link.client,
    role: (handle) => roleOf(ctx, handle),
    hasBot: () => companions.hasBot(ctx),
    pausedUntil,
    workspace,
    ask: async (prompt) => {
      const r = await triage(ctx, prompt);
      return r.ok ? r.text : '';
    },
    rung: (prompt, rung) => askRung((p, tier, effort) => triage(ctx, p, tier, effort), prompt, rung),
    modelSettings: () => modelSettingsOf(ctx),
    pollMs: 5000,
    pickupS: pipeline.PICKUP_S,
    companionWaitS: 3 * 3600,
    stallS: STALL_S,
  };
  const ment: mentions.MentionDeps = {
    ctx,
    db,
    chats,
    owners: features.chats,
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
    retryMs: pipeline.HALT_RETRY_S * 1000,
    stopped: stopping.signal,
  };
  const watch: watchEngine.WatchDeps = {
    ctx,
    db,
    chats,
    t3: realWatchChats(ctx),
    mcp: new McpPool((server) => specOf(ctx, server)),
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
    signIns: new SignIns(ctx),
    features,
    link,
    agentQueue,
    docketQueue,
    indexQueue,
    watchQueue,
    lookQueue,
    watch,
    pipeline: pipe,
    mentions: ment,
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
  const d = a.pipeline;
  const fields = (runId: string) => ({ run: { id: runId } });
  return {
    hello: () => Promise.resolve({ agent: a.ctx.env.agentId }),
    runMention: async (input) => {
      if (!mentions.fromOwner(a.ctx, input.comment.by))
        throw refuse(403, "only this agent's owner starts its companions");
      mentions.dispatched(a.mentions, input);
      await add(a.docketQueue, mentionRun, input, { jobId: `mention-${safe(input.mentionId)}` });
      return { ok: true as const };
    },
    startRun: async (input) => {
      await runDocket(d, 'start', fields(input.runId), owner.startRun(input));
      return { ok: true as const };
    },
    decide: async (input) => {
      await runDocket(d, 'decide', fields(input.runId), owner.decide(input)).catch(refused);
      return { ok: true as const };
    },
    stopRun: async (input) => {
      await runDocket(d, 'stop', fields(input.runId), owner.stopRun(input.runId, input.by));
      return { ok: true as const };
    },
    steer: async (input) => ({
      taken: await runDocket(d, 'steer', fields(input.runId), owner.steer(input.runId, input.text)),
    }),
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
        Effect.runPromise(a.features.waits.run(data, () => postpone(job), toMs(ctx.now()))),
      ),
      handle(release, (data) => releaseWorktrees(ctx, data.thread)),
    ],
    connection,
    { concurrency: 4 },
  );
  // long steps mostly wait on a chat; the Docket service paces runs (WIP), mentions wait for one of MAX_CHATS
  const docketWorker = workerOf(
    DOCKET,
    [
      handle(docketTick, async (data, job, cancelled) => {
        const d = a.pipeline;
        // cancelled by its owner: the run stops, as its card's Stop does
        cancelled.addEventListener('abort', () => {
          const by = String(cancelled.reason);
          void runDocket(d, 'stop', { run: { id: data.runId } }, owner.stopRun(data.runId, by)).catch(() => undefined);
        });
        const next = await runDocket(d, 'tick', { run: { id: data.runId } }, tick(data.runId), cancelled);
        await again(job.id, next === undefined ? undefined : Date.now() + next, 'the next look');
      }),
      handle(docketEffects, async (data, job, cancelled) => {
        const fields = { run: { id: data.runId }, effect: { lane: data.lane } };
        const due = await runDocket(a.pipeline, 'effects', fields, drain(data.runId, data.lane), cancelled);
        await again(job.id, due, 'its next try');
      }),
      handle(pipelineStep, (data) => a.pipeline.kick(data.runId)),
      handle(pipelineStall, (data) => a.pipeline.kick(data.runId)),
      handle(mentionRun, (data, job, cancelled) => {
        stopChatOn(cancelled, ctx, a.mentions.chats, () => (job.data as { thread?: string }).thread);
        // cancelled by its owner: its machine stops the chat in a job of its own, which sees T3 settle it
        cancelled.addEventListener('abort', () => {
          void mentions.cancel(a.mentions, job.data as typeof data, String(cancelled.reason)).catch(() => undefined);
        });
        let kept = data;
        return mentions.runMention(
          a.mentions,
          data,
          async (change) => {
            kept = { ...kept, ...change };
            await job.updateData(kept);
          },
          cancelled,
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
      handle(codeIndex, (data, _job, cancelled) => runIndex(ctx, data, cancelled)),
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

export function roleOf(ctx: Ctx, handle: string | undefined): ReturnType<pipeline.PipelineDeps['role']> {
  const c = handle ? companions.find(ctx, handle) : undefined;
  return c ? { name: c.name, role: c.role, prompt: c.prompt } : undefined;
}

// After a start: each Docket run that is not over ticks, and each lane with effects pending drains (an upgrade from
// before the reconciler left none of its jobs; a crash may have lost a kick).
export async function docketSweep(a: Agent): Promise<void> {
  const d = a.pipeline;
  const done = new Set(['stopped', 'merged']); // a failed run may still be halting its chats
  const going = d.db.select({ runId: runs.runId, stage: runs.stage }).from(runs).all();
  for (const r of going) if (!done.has(r.stage)) await d.kick(r.runId);
  for (const p of pendingRuns(d)) await d.drain(p.runId, p.lane);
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
  const timer = setInterval(() => void tick(), 60_000);
  return () => {
    clearInterval(timer);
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
  const timer = setInterval(() => void tick(), 60_000);
  return () => {
    clearInterval(timer);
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
  const timer = setInterval(() => void tick(), SCAN_MS);
  return () => {
    clearInterval(timer);
  };
}
