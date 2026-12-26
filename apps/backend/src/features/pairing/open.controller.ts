// "Open T3" on the hub: a navigation to the agent's T3, signed in on the way (utils/open.ts), so a redirect, never JSON.
import { headerOf, validPathPass } from '@agentlab/platform/auth';
import type { Logger } from '@agentlab/platform/log';
import { Cause, Context, Effect, Exit, Layer } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Http, type Shell } from '@/core/http.ts';
import { Runner } from '@/core/runner.ts';
import { DisplayViewerService, HubForbidden, HubNotFound, resolveRoute } from '@/features/display/index.ts';
import { PairingHubController } from './hub.controller.ts';
import { hop } from './utils/hop.ts';
import { openT3 } from './utils/open.ts';

export interface OpenOptions {
  published: boolean;
  shell: Shell;
  log: Logger;
}

export class PairingOpenController extends Context.Service<
  PairingOpenController,
  { readonly mount: (app: FastifyInstance, options: OpenOptions) => void }
>()('agentlab/pairing/PairingOpenController', {
  make: Effect.gen(function* make() {
    const http = yield* Http;
    const run = yield* Runner;
    const viewer = yield* DisplayViewerService;
    const { open } = yield* PairingHubController;
    return {
      mount: (app, { published, shell, log }) => {
        app.get('/api/agents/:agent/t3', (req: FastifyRequest, reply: FastifyReply) => {
          const text = (code: number, why: string) =>
            http.send(shell, req, reply, code, why, 'text/plain; charset=utf-8');
          const who = viewer.identify(req, published);
          if (!who.ok) return text(403, `Not allowed (${who.why}).`);
          // another site's page may not pair this browser: only the hub's own pages, or an address typed in
          const url = new URL(req.url, 'http://hub');
          const to = url.searchParams.get('to') ?? '/';
          const site = headerOf(req.headers)('sec-fetch-site');
          // (or the hub's own pass, from its http page on the short name: hop.ts)
          const passed = validPathPass(url.searchParams.get('pass') ?? '', `${url.pathname} ${to}`);
          if (site !== undefined && site !== 'same-origin' && site !== 'none' && !passed)
            return text(403, 'Cross-site request refused.');
          const agent = url.pathname.split('/')[3] ?? '';
          const opening = Effect.gen(function* opening() {
            const v = yield* viewer.view(req, who.viewer, published);
            resolveRoute([open], v.ctx, 'GET', url.pathname.replace(/\/+$/, ''));
            const onward =
              published && headerOf(req.headers)('x-forwarded-proto') !== 'https'
                ? hop(v.ctx.cluster, { host: v.ctx.host, agent, path: url.pathname, to })
                : '';
            if (onward) return { location: onward, cookies: [] };
            const forwarded = (headerOf(req.headers)('x-forwarded-for') ?? '').split(',')[0]?.trim();
            return yield* Effect.promise(() =>
              openT3(v, agent, to, {
                cookie: headerOf(req.headers)('cookie') ?? '',
                userAgent: headerOf(req.headers)('user-agent') ?? '',
                ip: forwarded || req.ip,
              }),
            );
          });
          return run.promise(
            Effect.map(Effect.exit(opening), (exit): FastifyReply => {
              if (Exit.isFailure(exit)) {
                const error = Cause.squash(exit.cause);
                if (error instanceof HubForbidden) return text(403, 'Not yours.');
                if (error instanceof HubNotFound) return text(404, 'Not found.');
                log.error('opening T3 failed:', error);
                return text(500, 'Something went wrong on the hub.');
              }
              const opened = exit.value;
              if (opened.cookies.length) void reply.header('Set-Cookie', opened.cookies);
              return reply
                .code(302)
                .header('Location', opened.location)
                .header('Cache-Control', 'no-store')
                .header('Referrer-Policy', 'no-referrer')
                .header('X-Hub-Build', shell.build)
                .send();
            }),
          );
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(Http.layer, PairingHubController.layer)),
  );
}
