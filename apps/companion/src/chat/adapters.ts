// Each chat app's transport, loaded when the companion runs that app (the others' code never loads).
import { loadAdapter } from '@agentlab/chat-adapters/registry';
import type { SlackTransport } from '@agentlab/chat-adapters/slack/transport';
import type { Transport } from '@agentlab/chat-adapters';
import type { ChatApp } from '@agentlab/cluster';
import { channelContext } from './context.ts';
import { useSlack } from './slack-ref.ts';

export async function transportFor(app: ChatApp): Promise<Transport> {
  const transport = (await loadAdapter(app)).transport(channelContext(app));
  if (app === 'slack') useSlack(transport as SlackTransport);
  return transport;
}
