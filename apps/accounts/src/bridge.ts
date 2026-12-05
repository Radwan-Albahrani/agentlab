// The companion bridge into this agent's T3 (contracts' bridge.ts), keyed by ~/.config/agent/bridge-key (no file: the
// bridge is off). A chat a companion bot starts (`companion`: its container) speaks for that companion's record: it
// gets the companion's Docket tools and the role the owner wrote for it.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, gt, inArray, lt } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Queue } from 'bullmq';
import type { z } from 'zod';
import { bridge, KEY_HEADER } from '@agentlab/contracts/bridge';
import { refuse, serve } from '@agentlab/contracts/fastify';
import { add } from '@agentlab/queue';
import * as companions from './companions.ts';
import type { Ctx } from './ctx.ts';
import { handovers, starts, type RunsDb } from './db/index.ts';
import type { Grants } from './docket/grants.ts';
import { handoverOver, moveHandover } from './docket/handover-machine.ts';
import { keyMatches } from './docket/link.ts';
import { isRecord, readJsonLoose, str } from './files.ts';
import { release } from './queue.ts';
import * as t3 from './t3.ts';

const START_KEPT_S = 86_400; // a retried start gets its chat back for a day

export interface BridgeDeps {
  ctx: Ctx;
  db: RunsDb;
  grants: Grants;
  agentQueue: Queue;
}

// '' when the companion's key is the bridge key (constant time), else why not.
export function refusal(ctx: Ctx, key: string): string {
  if (!existsSync(ctx.paths.bridgeKey)) return 'bridge disabled';
  return keyMatches(ctx.paths.bridgeKey, key) ? '' : 'bad key';
}

type StartInput = z.output<typeof bridge.start.input>;

const inFlight = new Map<string, Promise<string>>();

// The chat for a start: the one this request id already opened, or a new one.
export function start(b: BridgeDeps, input: StartInput): Promise<string> {
  const kept = b.db
    .select()
    .from(starts)
    .where(and(eq(starts.requestId, input.requestId), gt(starts.at, b.ctx.now() - START_KEPT_S)))
    .get();
  if (kept) return Promise.resolve(kept.thread);
  const running = inFlight.get(input.requestId);
  if (running) return running;
  const work = startNew(b, input).finally(() => inFlight.delete(input.requestId));
  inFlight.set(input.requestId, work);
  return work;
}

async function startNew(b: BridgeDeps, input: StartInput): Promise<string> {
  const title = input.title ? ['--title', input.title.slice(0, 120)] : [];
  const model = input.tier === 'standard' ? t3.standardArgs(b.ctx) : [];
  const args = ['start', '--json', ...title, ...model, input.project, '-'];
  const p = companions.ofContainer(b.ctx, input.companion ?? '');
  const role = p?.prompt ? `You work as ${p.name}. The owner describes your role:\n${p.prompt}\n\n` : '';
  const started = await b.grants.granting(async () => {
    const r = await t3.thread(b.ctx, args, role + input.message);
    const thread = str(r.out['threadId']);
    if (thread && p) b.grants.grant(thread, p.id, b.ctx.now());
    return { r, thread };
  });
  const { r, thread } = started;
  if (r.timedOut) throw refuse(504, 't3 timed out');
  if (!r.ok || !thread) throw refuse(502, `T3 did not start the chat: ${(r.stderr || str(r.out['raw'])).slice(-300)}`);
  b.db.insert(starts).values({ requestId: input.requestId, thread, at: b.ctx.now() }).onConflictDoNothing().run();
  b.db
    .delete(starts)
    .where(lt(starts.at, b.ctx.now() - START_KEPT_S))
    .run(); // older ones are no use any more
  return thread;
}

function claudeEnv(ctx: Ctx): Record<string, string | undefined> {
  // a bare `claude` call misses Claude's own settings env (the account pool's address): --setting-sources '' drops it
  const settings = readJsonLoose(ctx.paths.claudeSettings);
  const extra = isRecord(settings) && isRecord(settings['env']) ? settings['env'] : {};
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [k, v] of Object.entries(extra)) env[k] = str(v);
  return env;
}

// One quick read-only model call on T3's default provider.
export async function triage(ctx: Ctx, prompt: string): Promise<{ ok: boolean; text: string }> {
  const model = str(t3.defaultSelection(ctx)?.['model']);
  if (model.startsWith('claude')) {
    // no MCP servers, settings, tools or saved session: about 2 s instead of 4-7
    const argv = [
      'claude',
      '-p',
      '--model',
      'haiku',
      '--max-turns',
      '1',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--tools',
      '',
      '--no-session-persistence',
    ];
    const r = await ctx.sh.exec(argv, { input: prompt, cwd: '/tmp', env: claudeEnv(ctx), timeoutMs: 120_000 });
    const text = r.stdout.trim();
    return { ok: r.code === 0 && Boolean(text), text: text || r.stderr.slice(-300) };
  }
  const out = join('/tmp', `triage-${process.pid}-${crypto.randomUUID()}.txt`);
  try {
    const argv = [
      'codex',
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '-s',
      'read-only',
      '-c',
      'model_reasoning_effort="low"',
      '-o',
      out,
      '-',
    ];
    const r = await ctx.sh.exec(argv, { input: prompt, cwd: '/tmp', timeoutMs: 120_000 });
    const text = existsSync(out) ? readFileSync(out, 'utf8') : '';
    return { ok: r.code === 0 && Boolean(text), text: text || r.stderr.slice(-300) };
  } finally {
    rmSync(out, { force: true });
  }
}

// {worktree: finished at | null while a chat on it runs} for the chat and its workers; undefined if T3 can't say.
async function worktreesOf(ctx: Ctx, thread: string): Promise<Record<string, unknown> | undefined> {
  const got = await t3.agentT3(ctx, 'worktrees-of', thread);
  return isRecord(got) ? got : undefined;
}

// The release job: the worktrees of a finished review's chat and its workers, dropped keeping nothing.
export async function releaseWorktrees(ctx: Ctx, thread: string): Promise<string> {
  const trees = await worktreesOf(ctx, thread);
  if (!trees) throw new Error('T3 could not say which worktrees the chat has');
  const there = Object.keys(trees).filter((w) => existsSync(w));
  if (!there.length) return 'no worktrees left';
  const r = await ctx.sh.exec(['agent-worktree-remove'], {
    input: there.map((w) => `${w}\n`).join(''),
    env: { ...process.env, DISCARD: '1', DRY: '' },
    timeoutMs: 1_800_000,
  });
  const summary = r.stdout.trim().split('\n').at(-1) || r.stderr.trim().slice(-300);
  ctx.log.info(`release ${thread}: ${summary}`);
  return summary;
}

export function serveBridge(app: FastifyInstance, b: BridgeDeps): void {
  const { ctx } = b;
  app.register((scope, _opts, done) => {
    scope.addHook('preHandler', async (req, reply) => {
      const given = req.headers[KEY_HEADER];
      const why = refusal(ctx, typeof given === 'string' ? given : '');
      if (why) await reply.code(403).send({ error: why });
    });
    serve(scope, bridge.start, async (input) => ({ threadId: await start(b, input) }));
    serve(scope, bridge.send, async (input) => {
      const r = await t3.thread(ctx, ['send', '--json', input.thread, '-'], input.message);
      if (r.timedOut) throw refuse(504, 't3 timed out');
      if (!r.ok) throw refuse(502, `T3 refused it: ${(r.stderr || str(r.out['raw'])).slice(-300)}`);
      return { ok: true as const, delivery: str(r.out['delivery']) };
    });
    serve(scope, bridge.respond, async (input) => {
      if (!(await t3.answer(ctx, input.thread, input.message).catch(t3Failed)))
        throw refuse(409, 'no pending question');
      return { ok: true as const };
    });
    serve(scope, bridge.stop, async (input) => {
      await t3.interrupt(ctx, input.thread).catch(t3Failed);
      return { ok: true as const };
    });
    serve(scope, bridge.archive, async (input) => {
      await t3.archive(ctx, input.thread).catch(t3Failed);
      return { ok: true as const };
    });
    serve(scope, bridge.release, async (input) => {
      await add(
        b.agentQueue,
        release,
        { thread: input.thread },
        { jobId: `release-${input.thread.replaceAll(':', '_')}` },
      );
      return { releasing: input.thread };
    });
    serve(scope, bridge.escalate, async (input) => {
      const selection = t3.defaultSelection(ctx);
      if (!selection) throw refuse(409, 'no default model');
      await t3.configure(ctx, input.thread, selection).catch(t3Failed);
      return { ok: true as const };
    });
    serve(scope, bridge.triage, async (input) => {
      const r = await triage(ctx, input.message);
      if (!r.ok) throw refuse(502, r.text || 'no answer');
      return { text: r.text };
    });
    // taken ones too: a companion that lost its job for one queues it again
    serve(scope, bridge.handovers, () => {
      const open = b.db
        .select()
        .from(handovers)
        .where(inArray(handovers.state, ['open', 'taken']))
        .all();
      return Promise.resolve({ items: open.map((h) => ({ id: h.id, kind: h.kind, repo: h.repo, number: h.number })) });
    });
    serve(scope, bridge.take, (input) => {
      const row = b.db.select().from(handovers).where(eq(handovers.id, input.id)).get();
      if (row && !handoverOver(row.state)) {
        const state = moveHandover(row.state, { type: 'take' });
        b.db
          .update(handovers)
          .set({ state, taken: row.taken ?? ctx.now() })
          .where(eq(handovers.id, row.id))
          .run();
      }
      return Promise.resolve({ ok: true as const });
    });
    serve(scope, bridge.handBack, (input) => {
      const row = b.db.select().from(handovers).where(eq(handovers.id, input.id)).get();
      if (row && !handoverOver(row.state)) {
        const answer =
          input.state === 'done'
            ? { verdict: input.verdict ?? '', summary: input.summary, url: input.url }
            : { problem: input.problem };
        const state = moveHandover(row.state, { type: input.state === 'done' ? 'answer' : 'refuse' });
        b.db
          .update(handovers)
          .set({ ...answer, state, answered: ctx.now() })
          .where(eq(handovers.id, row.id))
          .run();
      }
      return Promise.resolve({ ok: true as const });
    });
    done();
  });
}

function t3Failed(error: unknown): never {
  throw refuse(502, `T3: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400));
}
