// The one webhook server of the service: every WhatsApp channel's GOWA posts to /whatsapp/<channel id> (agentctl renders
// that URL into it), and the channel's transport checks the signature and handles the event.
import type { Server } from 'bun';
import { ChannelId } from '@agentlab/contracts/channels';
import type { ChannelsService } from './service.ts';

export function webhookServer(service: ChannelsService, port: number): Server<undefined> {
  return Bun.serve({
    port,
    hostname: port ? '0.0.0.0' : '127.0.0.1',
    fetch: (req) => route(service, req),
  });
}

export async function route(service: ChannelsService, req: Request): Promise<Response> {
  const [, app, id = '', ...rest] = new URL(req.url).pathname.split('/');
  if (app !== 'whatsapp' || rest.length || !ChannelId.safeParse(id).success) return new Response(null, { status: 404 });
  const actor = service.actors.get(id);
  if (actor?.channel.app !== 'whatsapp') return new Response(null, { status: 404 });
  return actor.webhook(req);
}
