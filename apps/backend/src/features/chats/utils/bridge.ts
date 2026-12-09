// The companion bridge's rules: which companion a key is, which chats it owns, and how it starts a chat. A chat a
// companion bot starts speaks for that companion's record: it gets the companion's Docket tools and the role the owner
// wrote for it.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { bridge } from '@agentlab/core/bridge';
import type { Effort, ModelSettings } from '@agentlab/core/models';
import { toMs } from '@agentlab/platform/utils/time';
import type { Model } from '@agentlab/t3';
import type { Features } from '../../../accounts/layers.ts';
import type { Ctx } from '../../../entry/accounts/ctx.ts';
import { keyMatches } from '../../agent-link/index.ts';
import { records as companions } from '../../companions/index.ts';
import type { Run } from '../runtime.controller.ts';
import { bridgeFailure } from './answer.ts';

export interface BridgeDeps {
  ctx: Ctx;
  features: Pick<Features, 'chats' | 'waits' | 'models' | 'reviews' | 'runReviews'>;
  // the release job of a finished review's chat, queued on the agent's queue
  releasing: (thread: string) => Promise<void>;
  // when the agent's model login was last written (epoch seconds, 0: none)
  changedAt: () => number;
  // routes of other features served under a companion's key, given the companion a request is from (PR watches)
  also?: ((scope: FastifyInstance, caller: (req: FastifyRequest) => string) => void) | undefined;
  run?: Run | undefined; // the reads of the companion's chats (runtime.controller.ts)
}

export type StartInput = z.output<typeof bridge.start.input>;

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
    Effect.runPromise(
      b.ctx.t3.client().start({
        project: input.project,
        title: input.title ?? '',
        prompt: role + input.message,
        model: modelOf(b.ctx.t3.modelSettings(), input.tier, input.effort),
      }),
    ).catch((error: unknown) => bridgeFailure(b.ctx, error, 'T3 did not start the chat')),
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
