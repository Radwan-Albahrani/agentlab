// The Discord adapter, as @agentlab/cluster's registry lists it.
import { adapter as registered } from '@agentlab/cluster';
import type { ChannelAdapter } from '../contract.ts';
import { DiscordTransport } from './transport.ts';

export const adapter: ChannelAdapter = {
  app: 'discord',
  storeKeys: registered('discord').storeKeys,
  transport: (ctx) => new DiscordTransport(ctx),
};
