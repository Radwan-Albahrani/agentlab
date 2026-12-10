// The companion bridge's rules that need no I/O: what it is given to run, and the model a chat it starts runs on.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { bridge } from '@agentlab/core/bridge';
import type { Effort, ModelSettings } from '@agentlab/core/models';
import type { Model } from '@agentlab/t3';
import type { Features } from '@/entry/accounts/layers.ts';

export interface BridgeDeps {
  features: Pick<Features, 'chats' | 'waits' | 'models' | 'reviews' | 'runReviews'>;
  // the release job of a finished review's chat, queued on the agent's queue
  releasing: (thread: string) => Promise<void>;
  // when the agent's model login was last written (epoch seconds, 0: none)
  changedAt: () => number;
  // routes of other features served under a companion's key, given the companion a request is from (PR watches)
  also?: ((scope: FastifyInstance, caller: (req: FastifyRequest) => string) => void) | undefined;
}

export type StartInput = z.output<typeof bridge.start.input>;

// default: T3's default model; leafy: the owner's tier for tasks; else the tier asked for.
export function modelOf(settings: ModelSettings, tier: StartInput['tier'], effort: Effort | undefined): Model {
  if (tier === 'default') return { kind: 'default', effort };
  return { kind: 'tier', tier: tier === 'leafy' ? settings.uses.leafy : tier, effort };
}
