// The companion bridge into this agent's T3 (contracts' bridge.ts). Each companion has its own key
// (~/.config/agent/bridge-keys/<name>.key), and the key says which companion calls: it starts chats as itself only,
// sends to, stops and ends only the chats it started (or Docket granted it), and answers only the hand-overs it took.
import { Effect } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { bridge, KEY_HEADER } from '@agentlab/core/bridge';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { toMs } from '@agentlab/platform/utils/time';
import type { Answer } from '@/features/reviews/index.ts';
import { RuntimeController } from './runtime.controller.ts';
import { bridgeFailure } from './utils/answer.ts';
import { companionOf, owns, start, type BridgeDeps } from './utils/bridge.ts';
import { triage } from './utils/triage.ts';

const WITHDRAWN_SHOWN_S = 3600; // a withdrawn hand-over is listed this long, for its companion to stop the review

export const BridgeController = {
  serve(app: FastifyInstance, b: BridgeDeps): void {
    const { ctx } = b;
    const t3 = () => ctx.t3.client();
    const failed = (error: unknown, what?: string): never => bridgeFailure(ctx, error, what);
    const callers = new WeakMap<FastifyRequest, string>();
    const caller = (req: FastifyRequest): string => callers.get(req) ?? '';
    const mine = (req: FastifyRequest, thread: string): void => {
      if (!owns(b, caller(req), thread)) throw refuse(403, 'not a chat this companion started');
    };
    app.register((scope, _opts, done) => {
      scope.addHook('preHandler', async (req, reply) => {
        const given = req.headers[KEY_HEADER];
        const who = companionOf(ctx, typeof given === 'string' ? given : '');
        if (!who) return reply.code(403).send({ error: 'not a companion of this agent' });
        callers.set(req, who);
      });
      serve(scope, bridge.start, async (input, req) => {
        if (input.companion && input.companion !== caller(req)) throw refuse(403, 'a companion starts chats as itself');
        return { threadId: await start(b, caller(req), input) };
      });
      serve(scope, bridge.send, async (input, req) => {
        mine(req, input.thread);
        const { delivery } = await Effect.runPromise(t3().message(input.thread, input.message)).catch(
          (error: unknown) => failed(error, 'T3 refused it'),
        );
        return { ok: true as const, delivery };
      });
      serve(scope, bridge.respond, async (input, req) => {
        mine(req, input.thread);
        const answered = await Effect.runPromise(t3().answer(input.thread, input.message)).catch((error: unknown) =>
          failed(error),
        );
        if (!answered) throw refuse(409, 'no pending question');
        return { ok: true as const };
      });
      serve(scope, bridge.stop, async (input, req) => {
        mine(req, input.thread);
        await Effect.runPromise(t3().interrupt(input.thread)).catch((error: unknown) => failed(error));
        return { ok: true as const };
      });
      serve(scope, bridge.archive, async (input, req) => {
        mine(req, input.thread);
        await Effect.runPromise(t3().archive(input.thread)).catch((error: unknown) => failed(error));
        await Effect.runPromise(b.features.chats.archived(input.thread, toMs(ctx.now())));
        return { ok: true as const };
      });
      serve(scope, bridge.release, async (input, req) => {
        mine(req, input.thread);
        await b.releasing(input.thread);
        return { releasing: input.thread };
      });
      serve(scope, bridge.escalate, async (input, req) => {
        mine(req, input.thread);
        const client = t3();
        const selection = client.selection.default();
        if (!selection) throw refuse(409, 'no default model');
        await Effect.runPromise(client.configure(input.thread, selection)).catch((error: unknown) => failed(error));
        return { ok: true as const };
      });
      serve(scope, bridge.triage, async (input) => {
        const r = await triage(ctx, input.message, input.model, input.effort);
        if (!r.ok) throw refuse(502, r.text || 'no answer');
        return { text: r.text };
      });
      serve(scope, bridge.models, () => Effect.runPromise(b.features.models.view));
      serve(scope, bridge.login, () => Promise.resolve({ changedAt: b.changedAt() }));
      serve(scope, bridge.restarts, async (input, req) => {
        mine(req, input.thread);
        return { cancelled: await Effect.runPromise(b.features.waits.cancelledIn(input.thread, toMs(ctx.now()))) };
      });
      // its own taken ones too: a companion that lost its job for one queues it again (one taken before takers were
      // kept is anyone's); and its own withdrawn in the last WITHDRAWN_SHOWN_S, whose review chats it stops
      serve(scope, bridge.handovers, async (_input, req) => {
        await Effect.runPromise(b.features.runReviews.withdrawStranded(ctx.now()));
        const listed = await Effect.runPromise(b.features.reviews.listedFor(caller(req), WITHDRAWN_SHOWN_S, ctx.now()));
        const items = listed.map((h) => ({
          id: h.id,
          kind: h.kind,
          repo: h.repo,
          number: h.number,
          state: h.state as 'open' | 'taken' | 'withdrawn',
        }));
        return { items };
      });
      serve(scope, bridge.take, async (input, req) => {
        const took = await Effect.runPromise(b.features.reviews.take(input.id, caller(req), ctx.now()));
        if (took === 'elsewhere') throw refuse(409, 'another companion took it');
        return { ok: true as const, taken: took === 'taken' };
      });
      serve(scope, bridge.handBack, async (input, req) => {
        const answer: Answer =
          input.state === 'done'
            ? { state: 'done', verdict: input.verdict ?? '', summary: input.summary, url: input.url, head: input.head }
            : { state: input.state, problem: input.problem };
        const handed = await Effect.runPromise(b.features.reviews.handBack(input.id, caller(req), answer, ctx.now()));
        if (handed === 'elsewhere') throw refuse(403, 'another companion took it');
        return { ok: true as const };
      });
      b.also?.(scope, caller);
      if (b.run) RuntimeController.companion(scope, b.run);
      done();
    });
  },
};
