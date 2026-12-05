// The Whatsapp adapter, as @agentlab/cluster's registry lists it.
import type { ChannelAdapter } from '../contract.ts';
import { WhatsappTransport } from './transport.ts';

export const adapter: ChannelAdapter = {
  app: 'whatsapp',
  storeKeys: 'wa:',
  transport: (ctx) => new WhatsappTransport(ctx),
};
