// The gate's HTTP: forwardAuth `/verify` (pass 1) and the pages (pass 2). The edge strips and sets the X-Agentlab-*
// headers; this decodes them, asks the service and sends its answer, whatever the request's method.
import { Effect } from 'effect';
import { log } from 'evlog';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { Headers, type Answer } from './schema.ts';
import type { SessionsService } from './service.ts';
import { TEXT } from './utils/answer.ts';

export const REQUEST_TIMEOUT_MS = 30_000;
export const MAX_HEADER_BYTES = 128 * 1024;

export class SessionsController {
  private readonly sessions: SessionsService['Service'];

  constructor(sessions: SessionsService['Service']) {
    this.sessions = sessions;
  }

  build(): FastifyInstance {
    const app = Fastify({
      logger: false,
      return503OnClosing: true,
      // the Python gate's limits: a slow client gets 30 s, and a big Cookie jar still fits (it took 64 KiB a line)
      requestTimeout: REQUEST_TIMEOUT_MS,
      http: { maxHeaderSize: MAX_HEADER_BYTES },
      // a path that isn't valid percent-encoding is still a path: pass 2 answers it as the Python gate did
      frameworkErrors: (error, req, reply) => {
        if (error.code === 'FST_ERR_BAD_URL' && (req.method === 'GET' || req.method === 'HEAD')) {
          this.page(req, reply).catch(() => this.plain(reply, 500, 'Internal error\n'));
          return;
        }
        this.plain(reply, 400, 'Bad request\n');
      },
    });
    // forwardAuth requests carry the original request's headers but never its body: nothing is parsed
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', (_req, _payload, done) => {
      done(null, undefined);
    });
    app.route({ method: ['GET', 'HEAD'], url: '/health', handler: (_req, reply) => this.plain(reply, 200, 'ok\n') });
    // forwardAuth may keep the original method, so /verify answers them all
    app.all('/verify', (req, reply) => this.verify(req, reply));
    app.all('/*', (req, reply) =>
      req.method === 'GET' || req.method === 'HEAD'
        ? this.page(req, reply)
        : Promise.resolve(this.plain(reply, 405, 'Method not allowed\n')),
    );
    // a method Fastify has no route for (WebDAV's PROPFIND, say) is refused like any other non-GET request
    app.setNotFoundHandler((_req, reply) => this.plain(reply, 405, 'Method not allowed\n'));
    app.setErrorHandler((error, _req, reply) => {
      log.error({ action: 'gate.request', error: String(error) });
      return this.plain(reply, 500, 'Internal error\n');
    });
    return app;
  }

  private async verify(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    return this.send(reply, await Effect.runPromise(this.sessions.verify(Headers.parse(req.headers))));
  }

  private async page(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    return this.send(reply, await Effect.runPromise(this.sessions.page(Headers.parse(req.headers), req.url)));
  }

  private plain(reply: FastifyReply, status: number, body: string): FastifyReply {
    return this.send(reply, { status, type: TEXT, body, extra: [] });
  }

  private send(reply: FastifyReply, { status, type, body, extra }: Answer): FastifyReply {
    reply.code(status).header('content-type', type).header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff').header('server', 'agentlab-gate');
    const cookies = extra.filter(([k]) => k.toLowerCase() === 'set-cookie').map(([, v]) => v);
    for (const [k, v] of extra) if (k.toLowerCase() !== 'set-cookie') reply.header(k, v);
    if (cookies.length) reply.header('set-cookie', cookies);
    return reply.send(reply.request.method === 'HEAD' ? '' : body);
  }
}
