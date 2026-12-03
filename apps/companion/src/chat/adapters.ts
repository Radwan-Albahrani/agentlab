// Each chat app's transport, loaded when the companion runs that app (the others' code never loads).
import type { ChatApp } from '@agentlab/cluster';
import { useSlack } from './slack-ref.ts';
import { SlackTransport } from './slack.ts';
import type { Transport } from './transport.ts';

export const TRANSPORTS: Record<ChatApp, () => Promise<Transport>> = {
  slack: () => {
    const slack = new SlackTransport();
    useSlack(slack);
    return Promise.resolve(slack);
  },
  telegram: async () => new (await import('./telegram.ts')).TelegramTransport(),
  whatsapp: async () => new (await import('./whatsapp.ts')).WhatsappTransport(),
  discord: async () => new (await import('./discord.ts')).DiscordTransport(),
};
