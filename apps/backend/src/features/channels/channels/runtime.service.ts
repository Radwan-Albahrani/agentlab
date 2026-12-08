// What the service runs against besides its database: where inbound events go, the hooks' client, the folders, the
// signing key and the clocks of its actors. main.ts makes the real ones; tests give fakes.
import { Context } from 'effect';
import type { ChannelContext, Transport } from '@agentlab/platform/chat';
import type { Inbound } from '@agentlab/core/channels';
import type { Logger } from '@agentlab/platform/log';
import type { Worker } from 'bullmq';
import type { ChannelActor } from './actor.service.ts';
import type { Paths } from './utils/context.ts';
import type { Hooks } from './utils/hooks.ts';

// Where inbound events go: the attached companion's queue, deduplicated by job id.
export interface Sink {
  deliver(companion: string, inbound: Inbound, jobId: string): Promise<void>;
}

export type Opener = (ctx: ChannelContext) => Promise<Transport>;

export interface Runtime {
  log: Logger;
  paths: Paths;
  hooks: Hooks;
  sink: Sink;
  // signs the approval a press of a watch's button by the person carries (@agentlab/platform/auth/approval), or says why
  // it can't (no key installed)
  approve?: (button: { action: string; value: string }) => { approval: string } | { unsigned: string };
  open?: Opener;
  watchMs?: number;
  connectMs?: number;
  // an attached companion's send worker on a channel, kept while it is attached (none in tests that drive sends directly)
  worker?: (actor: ChannelActor, companion: string) => Worker;
}

export class ChannelsRuntime extends Context.Service<ChannelsRuntime, Runtime>()('agentlab/channels/ChannelsRuntime') {}
