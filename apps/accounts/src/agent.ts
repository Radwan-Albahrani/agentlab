// The Accounts app's parts wired together: its database, its queues and workers, the Docket link and what the
// service may ask of this agent.
import { existsSync } from 'node:fs';
import type { ConnectionOptions, Queue, Worker } from 'bullmq';
import type { Handlers } from '@agentlab/contracts';
import { refuse } from '@agentlab/contracts/fastify';
import { HALT_CHECK_MS, STALL_S } from '@agentlab/docket';
import { add, handle, queueOf, ReleasedError, workerOf } from '@agentlab/queue';
import { releaseWorktrees, triage } from './bridge.ts';
import * as companions from './companions.ts';
import type { Ctx } from './ctx.ts';
import type { RunsDb } from './db/index.ts';
import { realChats, type Chats } from './docket/chats.ts';
import { Grants } from './docket/grants.ts';
import { DocketLink, type SERVED, type ToDocket } from './docket/link.ts';
import * as mentions from './docket/mentions.ts';
import * as pipeline from './docket/pipeline.ts';
import { realWorkspace, type Workspace } from './docket/repos.ts';
import { due, enqueue, runIndex } from './codeindex-job.ts';
import {
  AGENT,
  CODE_INDEX,
  codeIndex,
  codeIndexNightly,
  DOCKET,
  docketReport,
  mentionRun,
  pipelineStall,
  pipelineStep,
  release,
  resume,
} from './queue.ts';
import * as pool from './pool.ts';
import * as resumer from './resumer.ts';
import { SignIns } from './signin.ts';
import { realWatchChats } from './watch/chats.ts';
import type * as watchEngine from './watch/engine.ts';
import { bullJobs, LOOK, watchWorkers, WATCH } from './watch/jobs.ts';
import { McpPool, specOf } from './watch/mcp.ts';

export interface Agent {
  ctx: Ctx;
  db: RunsDb;
  signIns: SignIns;
  grants: Grants;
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
  const grants = new Grants(db);
  const workspace = workspaceOf(ctx);
  const link = new DocketLink(ctx, async (client) => {
    await tellCompanions(ctx, client, workspace);
    await pipeline.reportResumables(pipe); // runs that ended before Docket knew what they can go back to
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
    const held = [await resumer.pausedUntil(agentQueue, ctx.now()), await poolFreeAt()].filter((t) => t !== undefined);
    return held.length ? Math.min(...held) : undefined;
  };
  let reports = 0;
  const report: pipeline.PipelineDeps['report'] = async (runId, stage, r) => {
    reports += 1;
    const data = { kind: 'stage' as const, runId, stage, at: ctx.now(), ...r };
    await add(docketQueue, docketReport, data, { jobId: `report-${safe(runId)}-${Date.now()}-${reports}` });
  };
  const stopping = new AbortController();
  const pipe: pipeline.PipelineDeps = {
    ctx,
    db,
    chats,
    gh: async (args) => {
      const r = await ctx.sh.exec(['gh', ...args], { cwd: ctx.env.workspace, timeoutMs: 120_000 });
      return { code: r.code, out: (r.stdout || r.stderr).trim() };
    },
    release: async (worktree) => {
      if (!existsSync(worktree)) return;
      // keeping anything unsaved as refs (agent-worktree-remove without DISCARD)
      await ctx.sh.exec(['agent-worktree-remove'], {
        input: `${worktree}\n`,
        env: { ...process.env, DISCARD: '', DRY: '' },
        timeoutMs: 1_800_000,
      });
    },
    enqueue: async (jobId, data, delayMs = 0) => {
      await add(docketQueue, pipelineStep, data, { jobId: safe(jobId), delay: delayMs });
    },
    arm: async (jobId, data, delayMs) => {
      await add(docketQueue, pipelineStall, data, { jobId: safe(jobId), delay: delayMs });
    },
    wake: async (runId) => {
      let found = false;
      for (const job of await docketQueue.getJobs(['waiting', 'prioritized', 'delayed', 'active'])) {
        if (job.name !== pipelineStep.name || (job.data as { runId?: string }).runId !== runId) continue;
        found = true;
        if (await job.isDelayed()) await job.promote();
      }
      return found;
    },
    line: async () => {
      const counts = await docketQueue.getJobCounts('active', 'waiting');
      return (counts['active'] ?? 0) >= STEP_SLOTS ? Math.max(0, (counts['waiting'] ?? 0) - 1) : undefined;
    },
    report,
    hasBot: () => companions.hasBot(ctx),
    pausedUntil,
    workspace,
    ask: async (prompt) => {
      const r = await triage(ctx, prompt);
      return r.ok ? r.text : '';
    },
    pollMs: 5000,
    sendWaitsMs: pipeline.SEND_WAITS_MS,
    holdRetryMs: pipeline.HOLD_RETRY_MS,
    pickupS: pipeline.PICKUP_S,
    companionWaitS: 3 * 3600,
    stallS: STALL_S,
    stopped: stopping.signal,
  };
  const ment: mentions.MentionDeps = {
    ctx,
    db,
    chats,
    grants,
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
    retryMs: pipeline.HALT_RETRY_MS,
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
    grants,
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
    if (error instanceof pipeline.StepError) throw refuse(409, error.message);
    throw error;
  };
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
      await pipeline.startRun(a.pipeline, input).catch(refused);
      return { ok: true as const };
    },
    decide: async (input) => {
      await pipeline.decide(a.pipeline, input).catch(refused);
      return { ok: true as const };
    },
    stopRun: async (input) => {
      await pipeline.stopRun(a.pipeline, input.runId, input.by);
      return { ok: true as const };
    },
    steer: async (input) => ({ taken: await pipeline.steer(a.pipeline, input.runId, input.text) }),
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

export function workers(a: Agent, connection: ConnectionOptions): Worker[] {
  const { ctx } = a;
  const agentWorker = workerOf(
    AGENT,
    [
      handle(resume, (data, job) => resumer.runResume(ctx, data, { later: () => resumer.postpone(job) })),
      handle(release, (data) => releaseWorktrees(ctx, data.thread)),
    ],
    connection,
    { concurrency: 4 },
  );
  // long steps mostly wait on a chat; the Docket service paces runs (WIP), mentions wait for one of MAX_CHATS
  const docketWorker = workerOf(
    DOCKET,
    [
      handle(pipelineStep, async (data, job, cancelled) => {
        // cancelled by its owner: the step's chat stops and its run fails, saying who stopped it
        stopChatOn(cancelled, ctx, a.pipeline.chats, () => (job.data as { thread?: string }).thread);
        cancelled.addEventListener('abort', () => {
          void pipeline.stepFailed(a.pipeline, data, `cancelled by ${String(cancelled.reason)}`).catch(() => undefined);
        });
        try {
          await pipeline.runStep(a.pipeline, rolesOf(ctx), data, pipeline.checkpointOf(job, data));
        } catch (error) {
          const letGo = error instanceof ReleasedError; // back in line, not a try
          if (!cancelled.aborted && !letGo && job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
            await pipeline.stepFailed(a.pipeline, data, pipeline.plainWhy(error));
          }
          throw error;
        }
      }),
      handle(pipelineStall, (data) => pipeline.stallJob(a.pipeline, data)),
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

export function rolesOf(ctx: Ctx): pipeline.Roles {
  return {
    role: (handle) => {
      const c = handle ? companions.find(ctx, handle) : undefined;
      return c ? { name: c.name, role: c.role, prompt: c.prompt } : undefined;
    },
  };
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

// The resumer's scan, each minute: a delayed resume job per chat a usage limit stopped.
export function scanLoop(a: Agent): () => void {
  const tick = async () => {
    try {
      await resumer.scan(a.ctx, a.agentQueue, await resumer.limited(a.ctx));
    } catch (error) {
      a.ctx.log.warn('resumer scan failed:', error);
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), resumer.SCAN_MS);
  return () => {
    clearInterval(timer);
  };
}
