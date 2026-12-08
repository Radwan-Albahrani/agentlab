// Everything that reaches the service from outside: its HTTP API (contracts/channels `channels`) and the webhook every
// WhatsApp channel's GOWA posts to. The control key (the watcher's, the hub's) lists every channel, applies the
// cluster's channels and attachments, sets what the owner chose for a companion and gives lifecycle events; a
// companion's key lists, reads and sets its policy through the channels it is attached to. A call is checked, handed to
// the service, and its refusals become HTTP ones.
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { channels as api, ChannelId } from '@agentlab/core/channels';
import { refuse, serve, useContracts } from '@agentlab/platform/rpc/fastify';
import type { Keys } from '../../../entry/channels/env.ts';
import { ChannelsService } from './service.ts';
import { callerOf, controlOnly, refusal } from './utils/callers.ts';
import { requestOf, sendResponse } from './utils/webhook.ts';

export class ChannelsController extends Context.Service<
  ChannelsController,
  {
    // the API, on the person's channels network
    readonly routes: (app: FastifyInstance, keys: () => Keys) => void;
    // GOWA's webhook, on each WhatsApp channel's own network (its transport checks the signature)
    readonly webhooks: (app: FastifyInstance) => void;
  }
>()('agentlab/channels/ChannelsController', {
  make: Effect.gen(function* make() {
    const service = yield* ChannelsService;
    const run = async <A>(work: Effect.Effect<A, unknown>): Promise<A> => {
      try {
        return await Effect.runPromise(work);
      } catch (error) {
        throw refusal(error);
      }
    };
    return {
      routes: (app, keys) => {
        useContracts(app);
        serve(app, api.list, async (_input, req) => {
          const caller = callerOf(req, keys());
          return Promise.resolve(service.list(caller.control ? undefined : caller.companion));
        });
        serve(app, api.settings, async (_input, req) => {
          const caller = callerOf(req, keys());
          return Promise.resolve(service.settings(caller.control ? undefined : caller.companion));
        });
        serve(app, api.query, async (input, req) => {
          const caller = callerOf(req, keys());
          if (caller.control) throw refuse(403, 'a read goes through a companion attached to the channel');
          const actor = await run(service.get(input.channel));
          return run(Effect.tryPromise({ try: () => actor.query(caller.companion, input.query), catch: (e) => e }));
        });
        serve(app, api.policy, async (input, req) => {
          const caller = callerOf(req, keys());
          if (caller.control) throw refuse(403, "a policy is a companion's own");
          const actor = await run(service.get(input.channel));
          await run(
            Effect.try({
              try: () => {
                actor.policy(caller.companion, input.policy);
              },
              catch: (e) => e,
            }),
          );
          return { ok: true as const };
        });
        serve(app, api.link, async (input, req) => {
          controlOnly(callerOf(req, keys()));
          const actor = await run(service.get(input.channel));
          // linking runs until the phone is linked or the code expires; the hub follows it through the status's link
          await run(Effect.tryPromise({ try: () => actor.startLink(input.phone), catch: (e) => e }));
          return { ok: true as const };
        });
        serve(app, api.apply, async (input, req) => {
          controlOnly(callerOf(req, keys()));
          await run(service.apply(input.channels));
          return { ok: true as const };
        });
        serve(app, api.setting, async (input, req) => {
          controlOnly(callerOf(req, keys()));
          await run(service.setting(input.companion, input.app, input.change, input.by));
          return { ok: true as const };
        });
        serve(app, api.control, async (input, req) => {
          controlOnly(callerOf(req, keys()));
          const actor = await run(service.get(input.channel));
          try {
            return await actor.control(input.event);
          } catch (error) {
            if (error instanceof Error && error.name === 'IllegalMove') throw refuse(409, error.message);
            throw refusal(error);
          }
        });
        app.get('/healthz', async () => Promise.resolve({ ok: true }));
      },
      webhooks: (app) => {
        app.removeAllContentTypeParsers();
        app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
          done(null, body);
        });
        app.all('/whatsapp/:id', async (req, reply) => {
          const id = (req.params as { id: string }).id;
          const actor = ChannelId.safeParse(id).success ? service.actors.get(id) : undefined;
          if (actor?.channel.app !== 'whatsapp') return reply.code(404).send();
          return sendResponse(reply, await actor.webhook(requestOf(req)));
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ChannelsService.layer));
}
