// The companion bridge into this agent's T3 (contracts' bridge.ts). Each companion has its own key
// (~/.config/agent/bridge-keys/<name>.key), and the key says which companion calls: it starts chats as itself only,
// sends to, stops and ends only the chats it started (or Docket granted it), and answers only the hand-overs it took.
// A chat a companion bot starts speaks for that companion's record: it gets the companion's Docket tools and the role
// the owner wrote for it.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, gt, gte, inArray, isNull, lt, or } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Queue } from 'bullmq';
import type { z } from 'zod';
import { bridge, KEY_HEADER } from '@agentlab/contracts/bridge';
import { refuse, serve } from '@agentlab/contracts/fastify';
import { add } from '@agentlab/queue';
import * as companions from './companions.ts';
import type { Ctx } from './ctx.ts';
import type { Stage } from '@agentlab/docket';
import { bridgedThreads, grants, handovers, runs, starts, type RunsDb } from './db/index.ts';
import type { Grants } from './docket/grants.ts';
import { handoverOver, moveHandover } from './docket/handover-machine.ts';
import { isOver } from './docket/pipeline.ts';
import { keyMatches } from './docket/link.ts';
import { isRecord, readJsonLoose, str } from './files.ts';
import { release } from './queue.ts';
import { cancelledIn } from './resumer.ts';
import { loginChangedAt } from './signin.ts';
import * as t3 from './t3.ts';
import type { WatchDeps } from './watch/engine.ts';
import { serveWatchBridge } from './watch/routes.ts';

const START_KEPT_S = 86_400; // a retried start gets its chat back for a day
const WITHDRAWN_SHOWN_S = 3600; // a withdrawn hand-over is listed this long, for its companion to stop the review

export interface BridgeDeps {
  ctx: Ctx;
  db: RunsDb;
  grants: Grants;
  agentQueue: Queue;
  watch?: WatchDeps | undefined; // PR watches (watch/routes.ts)
}

// The companion whose key `key` is (constant time); '' when it is none of theirs.
export function companionOf(ctx: Ctx, key: string): string {
  let names: string[];
  try {
    names = readdirSync(ctx.paths.bridgeKeys);
  } catch {
    return '';
  }
  for (const file of names) {
    const name = file.endsWith('.key') ? file.slice(0, -4) : '';
    if (companions.CONTAINER.test(name) && keyMatches(join(ctx.paths.bridgeKeys, file), key)) return name;
  }
  return '';
}

// Whether `companion` started chat `thread` through the bridge, or Docket granted it to that companion's record.
export function owns(b: Pick<BridgeDeps, 'ctx' | 'db'>, companion: string, thread: string): boolean {
  const started = b.db.select().from(bridgedThreads).where(eq(bridgedThreads.thread, thread)).get();
  if (started) return started.companion === companion;
  const granted = b.db.select().from(grants).where(eq(grants.thread, thread)).get()?.companion;
  return Boolean(granted) && granted === companions.ofContainer(b.ctx, companion)?.id;
}

type StartInput = z.output<typeof bridge.start.input>;

const inFlight = new Map<string, Promise<string>>();

// The chat for a start: the one this companion's request id already opened, or a new one.
export function start(b: BridgeDeps, companion: string, input: StartInput): Promise<string> {
  const request = `${companion}/${input.requestId}`;
  const kept = b.db
    .select()
    .from(starts)
    .where(and(eq(starts.requestId, request), gt(starts.at, b.ctx.now() - START_KEPT_S)))
    .get();
  if (kept) return Promise.resolve(kept.thread);
  const running = inFlight.get(request);
  if (running) return running;
  const work = startNew(b, companion, request, input).finally(() => inFlight.delete(request));
  inFlight.set(request, work);
  return work;
}

async function startNew(b: BridgeDeps, companion: string, request: string, input: StartInput): Promise<string> {
  const title = input.title ? ['--title', input.title.slice(0, 120)] : [];
  const model = input.tier === 'standard' ? t3.standardArgs(b.ctx, input.effort) : t3.defaultArgs(b.ctx, input.effort);
  const args = ['start', '--json', ...title, ...model, input.project, '-'];
  const p = companions.ofContainer(b.ctx, companion);
  const role = p?.prompt ? `You work as ${p.name}. The owner describes your role:\n${p.prompt}\n\n` : '';
  const started = await b.grants.granting(async () => {
    const r = await t3.thread(b.ctx, args, role + input.message);
    const thread = str(r.out['threadId']);
    if (thread) {
      b.db.insert(bridgedThreads).values({ thread, companion, at: b.ctx.now() }).onConflictDoNothing().run();
    }
    if (thread && p) b.grants.grant(thread, p.id, b.ctx.now());
    return { r, thread };
  });
  const { r, thread } = started;
  if (r.timedOut) throw refuse(504, 't3 timed out');
  if (!r.ok || !thread) throw refuse(502, `T3 did not start the chat: ${(r.stderr || str(r.out['raw'])).slice(-300)}`);
  b.db.insert(starts).values({ requestId: request, thread, at: b.ctx.now() }).onConflictDoNothing().run();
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

// One read-only model call on T3's default provider: the quick model, or Sonnet (standard) or Opus (deep) at an effort.
const TRIAGE_MODEL = { quick: 'haiku', standard: 'sonnet', deep: 'opus' } as const;

export async function triage(
  ctx: Ctx,
  prompt: string,
  tier: keyof typeof TRIAGE_MODEL = 'quick',
  effort?: 'low' | 'medium',
): Promise<{ ok: boolean; text: string }> {
  const model = str(t3.defaultSelection(ctx)?.['model']);
  if (model.startsWith('claude')) {
    // no MCP servers, settings, tools or saved session: about 2 s instead of 4-7
    const argv = [
      'claude',
      '-p',
      '--model',
      TRIAGE_MODEL[tier],
      ...(effort ? ['--effort', effort] : []),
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
      `model_reasoning_effort="${effort ?? 'low'}"`,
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
  const callers = new WeakMap<FastifyRequest, string>();
  const caller = (req: FastifyRequest): string => callers.get(req) ?? '';
  const mine = (req: FastifyRequest, thread: string): void => {
    if (!owns(b, caller(req), thread)) throw refuse(403, 'not a chat this companion started');
  };
  app.register((scope, _opts, done) => {
    scope.addHook('preHandler', async (req, reply) => {
      const given = req.headers[KEY_HEADER];
      const who = companionOf(ctx, typeof given === 'string' ? given : '');
      if (!who) return reply.code(403).send({ error: 'not a companion of this agent' });
      callers.set(req, who);
    });
    serve(scope, bridge.start, async (input, req) => {
      if (input.companion && input.companion !== caller(req)) throw refuse(403, 'a companion starts chats as itself');
      return { threadId: await start(b, caller(req), input) };
    });
    serve(scope, bridge.send, async (input, req) => {
      mine(req, input.thread);
      const r = await t3.thread(ctx, ['send', '--json', input.thread, '-'], input.message);
      if (r.timedOut) throw refuse(504, 't3 timed out');
      if (!r.ok) throw refuse(502, `T3 refused it: ${(r.stderr || str(r.out['raw'])).slice(-300)}`);
      return { ok: true as const, delivery: str(r.out['delivery']) };
    });
    serve(scope, bridge.respond, async (input, req) => {
      mine(req, input.thread);
      if (!(await t3.answer(ctx, input.thread, input.message).catch(t3Failed)))
        throw refuse(409, 'no pending question');
      return { ok: true as const };
    });
    serve(scope, bridge.stop, async (input, req) => {
      mine(req, input.thread);
      await t3.interrupt(ctx, input.thread).catch(t3Failed);
      return { ok: true as const };
    });
    serve(scope, bridge.archive, async (input, req) => {
      mine(req, input.thread);
      await t3.archive(ctx, input.thread).catch(t3Failed);
      return { ok: true as const };
    });
    serve(scope, bridge.release, async (input, req) => {
      mine(req, input.thread);
      await add(
        b.agentQueue,
        release,
        { thread: input.thread },
        { jobId: `release-${input.thread.replaceAll(':', '_')}` },
      );
      return { releasing: input.thread };
    });
    serve(scope, bridge.escalate, async (input, req) => {
      mine(req, input.thread);
      const selection = t3.defaultSelection(ctx);
      if (!selection) throw refuse(409, 'no default model');
      await t3.configure(ctx, input.thread, selection).catch(t3Failed);
      return { ok: true as const };
    });
    serve(scope, bridge.triage, async (input) => {
      const r = await triage(ctx, input.message, input.model, input.effort);
      if (!r.ok) throw refuse(502, r.text || 'no answer');
      return { text: r.text };
    });
    serve(scope, bridge.login, () => Promise.resolve({ changedAt: loginChangedAt(ctx) }));
    serve(scope, bridge.restarts, async (input, req) => {
      mine(req, input.thread);
      return { cancelled: await cancelledIn(b.agentQueue, input.thread) };
    });
    // its own taken ones too: a companion that lost its job for one queues it again (one taken before takers were
    // kept is anyone's); and its own withdrawn in the last WITHDRAWN_SHOWN_S, whose review chats it stops
    serve(scope, bridge.handovers, (_input, req) => {
      withdrawOrphans(b.db, ctx.now());
      const mineOrAnyone = or(isNull(handovers.taker), eq(handovers.taker, caller(req)));
      const listed = b.db
        .select()
        .from(handovers)
        .where(
          or(
            eq(handovers.state, 'open'),
            and(eq(handovers.state, 'taken'), mineOrAnyone),
            and(eq(handovers.state, 'withdrawn'), mineOrAnyone, gte(handovers.answered, ctx.now() - WITHDRAWN_SHOWN_S)),
          ),
        )
        .all();
      const items = listed.map((h) => ({
        id: h.id,
        kind: h.kind,
        repo: h.repo,
        number: h.number,
        state: h.state as 'open' | 'taken' | 'withdrawn',
      }));
      return Promise.resolve({ items });
    });
    serve(scope, bridge.take, (input, req) => {
      const row = b.db.select().from(handovers).where(eq(handovers.id, input.id)).get();
      if (!row || handoverOver(row.state)) return Promise.resolve({ ok: true as const, taken: false });
      if (row.taker && row.taker !== caller(req)) throw refuse(409, 'another companion took it');
      const state = moveHandover(row.state, { type: 'take' });
      b.db
        .update(handovers)
        .set({ state, taken: row.taken ?? ctx.now(), taker: caller(req) })
        .where(eq(handovers.id, row.id))
        .run();
      return Promise.resolve({ ok: true as const, taken: true });
    });
    serve(scope, bridge.handBack, (input, req) => {
      const row = b.db.select().from(handovers).where(eq(handovers.id, input.id)).get();
      if (row && !handoverOver(row.state)) {
        if (row.taker && row.taker !== caller(req)) throw refuse(403, 'another companion took it');
        const answer =
          input.state === 'done'
            ? { verdict: input.verdict ?? '', summary: input.summary, url: input.url, head: input.head }
            : { problem: input.problem };
        const event = { done: 'answer', refused: 'refuse', withdrawn: 'withdraw' } as const;
        const state = moveHandover(row.state, { type: event[input.state] });
        b.db
          .update(handovers)
          .set({ ...answer, state, answered: ctx.now() })
          .where(eq(handovers.id, row.id))
          .run();
      }
      return Promise.resolve({ ok: true as const });
    });
    if (b.watch) serveWatchBridge(scope, b.watch, caller);
    done();
  });
}

// A hand-over still open or taken whose run is over (one an earlier version left when its run stopped): withdrawn, so
// its companion stops the review instead of keeping on with it.
function withdrawOrphans(db: RunsDb, now: number): void {
  const rows = db
    .select({ id: handovers.id, state: handovers.state, stage: runs.stage })
    .from(handovers)
    .innerJoin(runs, eq(runs.runId, handovers.runId))
    .where(inArray(handovers.state, ['open', 'taken']))
    .all();
  for (const r of rows) {
    if (!isOver(r.stage as Stage)) continue;
    db.update(handovers)
      .set({ state: moveHandover(r.state, { type: 'withdraw' }), problem: 'the run no longer wants it', answered: now })
      .where(eq(handovers.id, r.id))
      .run();
  }
}

function t3Failed(error: unknown): never {
  throw refuse(502, `T3: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400));
}
