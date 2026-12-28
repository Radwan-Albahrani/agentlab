// The Accounts app's routes for shared builds: `shared-build`'s, for the owner's key, and the door Docket moves the
// files through, for the link key.
import { agentBuilds, BUILD_DOOR, DoorResult } from '@agentlab/core/builds';
import { KEY_HEADER } from '@agentlab/core/docket-link';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { keyMatches } from '@/core/key.ts';
import { Runner } from '@/core/runner.ts';
import { BuildsAgentService } from './agent.service.ts';
import type { BuildsFailed } from './errors.ts';
import { SHA_HEADER, SIZE_HEADER } from './transfer.client.ts';

interface Door {
  Params: { ticket: string };
}

export class BuildsController extends Context.Service<
  BuildsController,
  {
    // `app` is a scope that admits the owner's key alone
    readonly routes: (app: FastifyInstance) => void;
    // the door, on the app itself: it checks the link key
    readonly door: (app: FastifyInstance) => void;
  }
>()('agentlab/builds/BuildsController', {
  make: Effect.gen(function* make() {
    const builds = yield* BuildsAgentService;
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const answer = <A>(work: Effect.Effect<A, BuildsFailed>): Promise<A> =>
      run(Effect.mapError(work, (e) => refuse(502, e.message)));
    const header = (req: FastifyRequest, name: string): string => {
      const given = req.headers[name];
      return typeof given === 'string' ? given : '';
    };
    const gone = { error: 'no such transfer' };
    return {
      routes: (app) => {
        serve(app, agentBuilds.get, (input) => answer(builds.get(input)));
        serve(app, agentBuilds.put, (input) => answer(builds.put(input)));
        serve(app, agentBuilds.release, (input) => answer(builds.release(input)));
        serve(app, agentBuilds.drop, (input) => answer(builds.drop(input)));
        serve(app, agentBuilds.list, () => answer(builds.list));
      },
      door: (app) => {
        app.register((scope, _opts, done) => {
          scope.addHook('onRequest', (req, reply, next) => {
            if (keyMatches(ctx.paths.docketLinkKey, header(req, KEY_HEADER))) next();
            else reply.code(403).send({ error: 'only Docket calls this' });
          });
          // the file itself, taken as it arrives
          scope.addContentTypeParser('application/octet-stream', (_req, payload, parsed) => {
            parsed(null, payload);
          });
          scope.get<Door>(`${BUILD_DOOR}/:ticket`, (req, reply) =>
            run(
              Effect.map(builds.source(req.params.ticket), (found) =>
                found
                  ? reply.type('application/octet-stream').header('content-length', found.size).send(found.stream)
                  : reply.code(404).send(gone),
              ),
            ),
          );
          scope.put<Door>(`${BUILD_DOOR}/:ticket`, (req, reply) =>
            run(
              Effect.map(
                builds.sink(req.params.ticket, req.body as Readable, {
                  size: Number(header(req, SIZE_HEADER)),
                  sha256: header(req, SHA_HEADER),
                }),
                (result) => (result ? reply.send(result) : reply.code(404).send(gone)),
              ),
            ),
          );
          scope.post<Door>(`${BUILD_DOOR}/:ticket/result`, (req, reply) =>
            run(
              Effect.andThen(
                builds.outcome(req.params.ticket, DoorResult.parse(req.body)),
                Effect.sync(() => reply.send({ ok: true })),
              ),
            ),
          );
          done();
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(BuildsAgentService.layer));
}
