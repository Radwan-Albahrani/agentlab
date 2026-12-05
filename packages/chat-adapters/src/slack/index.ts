// The Slack adapter, as @agentlab/cluster's registry lists it.
import type { ChannelAdapter } from '../contract.ts';
import { SlackTransport } from './transport.ts';

export const adapter: ChannelAdapter = {
  app: 'slack',
  storeKeys: '',
  transport: (ctx) => new SlackTransport(ctx),
};
