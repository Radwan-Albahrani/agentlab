// The Discord adapter, as @agentlab/cluster's registry lists it.
import type { ChannelAdapter } from '../contract.ts';
import { DiscordTransport } from './transport.ts';

export const adapter: ChannelAdapter = {
  app: 'discord',
  storeKeys: 'dc:',
  transport: (ctx) => new DiscordTransport(ctx),
};
