// `agentctl channel add|remove|list|attach|detach|move|rename` (command.ts) and how the host reaches a person's channels
// service (service.ts).
import type { ClusterChannel } from '@agentlab/platform/cluster';
import { Effect, Layer } from 'effect';
import { Config, type Cluster } from '@/core/config.ts';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { Util } from '@/core/util.ts';
import { edge } from '@/core/utils/edge.ts';
import { Verified } from '@/core/verified.ts';
import { ApplyLayer } from '@/features/apply/index.ts';
import { StacksLayer } from '@/features/stacks/index.ts';
import { UpdatesLayer } from '@/features/updates/index.ts';
import { ChannelsCommand, type ChannelOps } from './command.ts';
import { ChannelsService, type Channels } from './service.ts';
import type { AttachOptions, Event } from './utils/channels.ts';

// The channels command and its service; need the core, the stacks and apply.
export const ChannelsLayer = ChannelsCommand.layer.pipe(Layer.provideMerge(ChannelsService.layer));

export { ChannelsService, type Channels } from './service.ts';
export type { AttachOptions, Event } from './utils/channels.ts';

// for the code that is not on Effect yet (deleted with its last caller)
const live = ChannelsLayer.pipe(
  Layer.provideMerge(ApplyLayer.pipe(Layer.provideMerge(UpdatesLayer.pipe(Layer.provideMerge(StacksLayer))))),
  Layer.provideMerge(
    Layer.mergeAll(Steps.layer, Verified.layer, Treehash.layer, Config.layer).pipe(Layer.provideMerge(Util.layer)),
  ),
);

let built: { command: ChannelOps; service: Channels } | undefined;

// The command over the live core, made on first use.
const made = (): { command: ChannelOps; service: Channels } => {
  built ??= edge.sync(
    Effect.gen(function* making() {
      return { command: yield* ChannelsCommand, service: yield* ChannelsService };
    }).pipe(Effect.provide(live)),
  );
  return built;
};

export const channelops = {
  serviceBase: (cfg: Cluster, who: string): string => edge.sync(made().service.serviceBase(cfg, who)),
  personFor: (cfg: Cluster, owner: string): string => edge.sync(made().command.personFor(cfg, owner)),
  add: (
    configPath: string,
    id: string,
    app: string,
    owner: string,
    label = '',
  ): Promise<{ channel: string; app: string; owner: string }> =>
    edge.promise(made().command.add(configPath, id, app, owner, label)),
  remove: (configPath: string, id: string): Promise<{ channel: string }> =>
    edge.promise(made().command.remove(configPath, id)),
  attach: (
    configPath: string,
    id: string,
    companion: string,
    o: AttachOptions,
  ): Promise<{ channel: string; companion: string }> =>
    edge.promise(made().command.attach(configPath, id, companion, o)),
  detach: (configPath: string, id: string, companion: string): Promise<{ channel: string; companion: string }> =>
    edge.promise(made().command.detach(configPath, id, companion)),
  move: (
    configPath: string,
    id: string,
    companion: string,
  ): Promise<{ channel: string; from: string; companion: string }> =>
    edge.promise(made().command.move(configPath, id, companion)),
  rename: (configPath: string, id: string, label: string): Promise<{ channel: string; label: string }> =>
    edge.promise(made().command.rename(configPath, id, label)),
  control: (configPath: string, id: string, event: Event): Promise<{ channel: string; state: string }> =>
    edge.promise(made().command.control(configPath, id, event)),
  list: (configPath: string): { channels: ClusterChannel[] } => edge.sync(made().command.list(configPath)),
};
