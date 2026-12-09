// The companion bridge into this agent's T3 (contracts' bridge.ts). Each companion has its own key
// (~/.config/agent/bridge-keys/<name>.key), and the key says which companion calls: it starts chats as itself only,
// sends to, stops and ends only the chats it started (or Docket granted it), and answers only the hand-overs it took.
// A chat a companion bot starts speaks for that companion's record: it gets the companion's Docket tools and the role
// the owner wrote for it.
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Queue } from 'bullmq';
import type { z } from 'zod';
import { bridge, KEY_HEADER, LIMITED } from '@agentlab/core/bridge';
import { levelOf, type Effort, type ModelSettings, type Tier } from '@agentlab/core/models';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { add } from '@agentlab/platform/queue';
import { records as companions } from '../features/companions/index.ts';
import type { Ctx } from '../entry/accounts/ctx.ts';
import type { Answer } from '../features/reviews/index.ts';
import type { Features } from './layers.ts';
import { keyMatches } from '../features/agent-link/index.ts';
import { readJsonLoose } from '@agentlab/platform/files';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { toMs } from '@agentlab/platform/utils/time';
import { release } from '../entry/accounts/queue.ts';
import { loginChangedAt } from '../features/sign-ins/index.ts';
import { T3Refused, T3Unreachable, type Model } from '@agentlab/t3';
import { parse as limitOf } from '@agentlab/t3/db/limits';
import { RuntimeController, type Run } from '../features/runtime/index.ts';
import { modelSettingsOf, t3, t3Of } from './t3.ts';
import type { WatchDeps } from '../features/watches/accounts/index.ts';
import { serveWatchBridge } from '../features/watches/accounts/index.ts';

const WITHDRAWN_SHOWN_S = 3600; // a withdrawn hand-over is listed this long, for its companion to stop the review

export interface BridgeDeps {
  ctx: Ctx;
  features: Pick<Features, 'chats' | 'waits' | 'models' | 'reviews' | 'runReviews'>;
  agentQueue: Queue;
  watch?: WatchDeps | undefined; // PR watches (watch/routes.ts)
  run?: Run | undefined; // the reads of the companion's chats (features/runtime)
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
export function owns(b: Pick<BridgeDeps, 'ctx' | 'features'>, companion: string, thread: string): boolean {
  const record = companions.ofContainer(b.ctx, companion)?.id;
  return Effect.runSync(b.features.chats.owns(companion, record, thread));
}

type StartInput = z.output<typeof bridge.start.input>;

const inFlight = new Map<string, Promise<string>>();

// The chat for a start: the one this companion's request id already opened, or a new one.
export async function start(b: BridgeDeps, companion: string, input: StartInput): Promise<string> {
  const request = `${companion}/${input.requestId}`;
  const kept = await Effect.runPromise(b.features.chats.keptStart(request, toMs(b.ctx.now())));
  if (kept) return kept;
  const running = inFlight.get(request);
  if (running) return running;
  const work = startNew(b, companion, request, input).finally(() => inFlight.delete(request));
  inFlight.set(request, work);
  return work;
}

// default: T3's default model; leafy: the owner's tier for tasks; else the tier asked for.
function modelOf(settings: ModelSettings, tier: StartInput['tier'], effort: Effort | undefined): Model {
  if (tier === 'default') return { kind: 'default', effort };
  return { kind: 'tier', tier: tier === 'leafy' ? settings.uses.leafy : tier, effort };
}

function startNew(b: BridgeDeps, companion: string, request: string, input: StartInput): Promise<string> {
  const { chats } = b.features;
  const p = companions.ofContainer(b.ctx, companion);
  const role = p?.prompt ? `You work as ${p.name}. The owner describes your role:\n${p.prompt}\n\n` : '';
  const open = Effect.promise(() =>
    t3(
      t3Of(b.ctx).start({
        project: input.project,
        title: input.title ?? '',
        prompt: role + input.message,
        model: modelOf(modelSettingsOf(b.ctx), input.tier, input.effort),
      }),
    ).catch((error: unknown) => t3Failed(error, 'T3 did not start the chat')),
  ).pipe(
    Effect.tap((threadId) =>
      chats.startedOverBridge({
        threadId,
        companionId: companion,
        personaId: p?.id,
        requestId: request,
        atMs: toMs(b.ctx.now()),
      }),
    ),
  );
  return Effect.runPromise(chats.granting(open));
}

function claudeEnv(ctx: Ctx): Record<string, string | undefined> {
  // a bare `claude` call misses Claude's own settings env (the account pool's address): --setting-sources '' drops it
  const settings = readJsonLoose(ctx.paths.claudeSettings);
  const extra = isRecord(settings) && isRecord(settings['env']) ? settings['env'] : {};
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [k, v] of Object.entries(extra)) env[k] = str(v);
  return env;
}

// One read-only model call on T3's default provider, on a tier (the owner's triage tier unless asked) at an effort.
export async function triage(
  ctx: Ctx,
  prompt: string,
  tier?: Tier,
  effort?: Effort,
): Promise<{ ok: boolean; text: string }> {
  const resolved = await t3(t3Of(ctx).tiers);
  const asked = tier ?? modelSettingsOf(ctx).uses.triage;
  if (!resolved) return { ok: false, text: 'T3 reports no model yet' };
  const chosen = resolved.tiers[asked];
  const level = levelOf(chosen, effort ?? (asked === 'quick' ? 'lowest' : undefined));
  const driver = resolved.driver;
  if (driver === 'claudeAgent') {
    // no MCP servers, settings, tools or saved session: about 2 s instead of 4-7
    const argv = [
      'claude',
      '-p',
      '--model',
      chosen.model,
      ...(level ? ['--effort', level] : []),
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
  if (driver !== 'codex') return { ok: false, text: `no headless model call for the ${driver} provider` };
  const out = join('/tmp', `triage-${process.pid}-${crypto.randomUUID()}.txt`);
  try {
    const argv = [
      'codex',
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '-s',
      'read-only',
      '-m',
      chosen.model,
      ...(level ? ['-c', `model_reasoning_effort="${level}"`] : []),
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

// The release job: the worktrees of a finished review's chat and its workers, dropped keeping nothing.
export function releaseWorktrees(ctx: Ctx, thread: string): Promise<string> {
  return t3(t3Of(ctx).release(thread));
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
      const { delivery } = await t3(t3Of(ctx).message(input.thread, input.message)).catch((error: unknown) =>
        t3Failed(error, 'T3 refused it'),
      );
      return { ok: true as const, delivery };
    });
    serve(scope, bridge.respond, async (input, req) => {
      mine(req, input.thread);
      if (!(await t3(t3Of(ctx).answer(input.thread, input.message)).catch((e: unknown) => t3Failed(e))))
        throw refuse(409, 'no pending question');
      return { ok: true as const };
    });
    serve(scope, bridge.stop, async (input, req) => {
      mine(req, input.thread);
      await t3(t3Of(ctx).interrupt(input.thread)).catch((e: unknown) => t3Failed(e));
      return { ok: true as const };
    });
    serve(scope, bridge.archive, async (input, req) => {
      mine(req, input.thread);
      await t3(t3Of(ctx).archive(input.thread)).catch((e: unknown) => t3Failed(e));
      await Effect.runPromise(b.features.chats.archived(input.thread, toMs(ctx.now())));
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
      const client = t3Of(ctx);
      const selection = client.selection.default();
      if (!selection) throw refuse(409, 'no default model');
      await t3(client.configure(input.thread, selection)).catch((e: unknown) => t3Failed(e));
      return { ok: true as const };
    });
    serve(scope, bridge.triage, async (input) => {
      const r = await triage(ctx, input.message, input.model, input.effort);
      if (!r.ok) throw refuse(502, r.text || 'no answer');
      return { text: r.text };
    });
    serve(scope, bridge.models, () => Effect.runPromise(b.features.models.view));
    serve(scope, bridge.login, () => Promise.resolve({ changedAt: loginChangedAt(ctx) }));
    serve(scope, bridge.restarts, async (input, req) => {
      mine(req, input.thread);
      return { cancelled: await Effect.runPromise(b.features.waits.cancelledIn(input.thread, toMs(ctx.now()))) };
    });
    // its own taken ones too: a companion that lost its job for one queues it again (one taken before takers were
    // kept is anyone's); and its own withdrawn in the last WITHDRAWN_SHOWN_S, whose review chats it stops
    serve(scope, bridge.handovers, async (_input, req) => {
      await Effect.runPromise(b.features.runReviews.withdrawStranded(ctx.now()));
      const listed = await Effect.runPromise(b.features.reviews.listedFor(caller(req), WITHDRAWN_SHOWN_S, ctx.now()));
      const items = listed.map((h) => ({
        id: h.id,
        kind: h.kind,
        repo: h.repo,
        number: h.number,
        state: h.state as 'open' | 'taken' | 'withdrawn',
      }));
      return { items };
    });
    serve(scope, bridge.take, async (input, req) => {
      const took = await Effect.runPromise(b.features.reviews.take(input.id, caller(req), ctx.now()));
      if (took === 'elsewhere') throw refuse(409, 'another companion took it');
      return { ok: true as const, taken: took === 'taken' };
    });
    serve(scope, bridge.handBack, async (input, req) => {
      const answer: Answer =
        input.state === 'done'
          ? { state: 'done', verdict: input.verdict ?? '', summary: input.summary, url: input.url, head: input.head }
          : { state: input.state, problem: input.problem };
      const handed = await Effect.runPromise(b.features.reviews.handBack(input.id, caller(req), answer, ctx.now()));
      if (handed === 'elsewhere') throw refuse(403, 'another companion took it');
      return { ok: true as const };
    });
    if (b.watch) serveWatchBridge(scope, b.watch, caller);
    if (b.run) RuntimeController.companion(scope, b.run);
    done();
  });
}

// A T3 call that failed, as the companion hears it: a timeout is 504, anything else 502 with T3's reason.
function t3Failed(error: unknown, what = 'T3'): never {
  const why = error instanceof T3Unreachable || error instanceof T3Refused ? error.why : String(error);
  if (why.endsWith('t3 timed out')) throw refuse(504, 't3 timed out');
  const [limited, resetsAt] = limitOf(why);
  if (limited) throw refuse(LIMITED, `${what}: ${why}`.slice(0, 400), { resets_at: resetsAt });
  throw refuse(502, `${what}: ${why}`.slice(0, 400));
}
