// The Telegram adapter, as @agentlab/cluster's registry lists it.
import type { ChannelAdapter } from '../contract.ts';
import { TelegramTransport } from './transport.ts';

export const adapter: ChannelAdapter = {
  app: 'telegram',
  storeKeys: 'tg:',
  transport: (ctx) => new TelegramTransport(ctx),
};
