// The service's HTTP API (contracts/channels `channels`): the control key (the watcher's) lists every channel, applies
// the cluster's channels and attachments and gives lifecycle events; a companion's key lists and reads through the
// channels it is attached to. Bearer keys, compared in constant time.
import { timingSafeEqual } from 'node:crypto';
import { channels as api } from '@agentlab/contracts/channels';
import { refuse, serve, useContracts } from '@agentlab/contracts/fastify';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { NotLive, Refused } from './errors.ts';
import type { ChannelsService } from './service.ts';

export interface Keys {
  control: string;
  companions: ReadonlyMap<string, string>; // companion name -> its key
}

type Caller = { control: true } | { control: false; companion: string };

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function callerOf(req: FastifyRequest, keys: Keys): Caller {
  const header = req.headers.authorization ?? '';
  const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (key && keys.control && same(key, keys.control)) return { control: true };
  for (const [companion, k] of keys.companions) if (key && k && same(key, k)) return { control: false, companion };
  throw refuse(401, 'a channels key is needed');
}

function controlOnly(caller: Caller): void {
  if (!caller.control) throw refuse(403, 'only the control key may do this');
}

function refusal(error: unknown): unknown {
  if (error instanceof Refused) return refuse(409, error.message);
  if (error instanceof NotLive) return refuse(503, error.message);
  return error;
}

export function buildApp(service: ChannelsService, keys: () => Keys): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1 << 20 });
  useContracts(app);
  serve(app, api.list, async (_input, req) => {
    const caller = callerOf(req, keys());
    return Promise.resolve(service.list(caller.control ? undefined : caller.companion));
  });
  serve(app, api.query, async (input, req) => {
    const caller = callerOf(req, keys());
    if (caller.control) throw refuse(403, 'a read goes through a companion attached to the channel');
    try {
      return await service.get(input.channel).query(caller.companion, input.query);
    } catch (error) {
      throw refusal(error);
    }
  });
  serve(app, api.policy, async (input, req) => {
    const caller = callerOf(req, keys());
    if (caller.control) throw refuse(403, "a policy is a companion's own");
    try {
      service.get(input.channel).policy(caller.companion, input.policy);
    } catch (error) {
      throw refusal(error);
    }
    return Promise.resolve({ ok: true as const });
  });
  serve(app, api.link, async (input, req) => {
    controlOnly(callerOf(req, keys()));
    const actor = service.get(input.channel);
    try {
      // linking runs until the phone is linked or the code expires; the hub follows it through the status's link
      await actor.startLink(input.phone);
    } catch (error) {
      throw refusal(error);
    }
    return { ok: true as const };
  });
  serve(app, api.apply, async (input, req) => {
    controlOnly(callerOf(req, keys()));
    try {
      await service.apply(input.channels);
    } catch (error) {
      throw refusal(error);
    }
    return { ok: true as const };
  });
  serve(app, api.control, async (input, req) => {
    controlOnly(callerOf(req, keys()));
    try {
      return await service.get(input.channel).control(input.event);
    } catch (error) {
      if (error instanceof Error && error.name === 'IllegalMove') throw refuse(409, error.message);
      throw refusal(error);
    }
  });
  app.get('/healthz', async () => Promise.resolve({ ok: true }));
  return app;
}
