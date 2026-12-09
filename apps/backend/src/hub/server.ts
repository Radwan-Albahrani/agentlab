// The hub's HTTP server (Fastify, port 8080 behind the edge): the web app and its JSON API, scoped to the signed-in
// person; /api/events, the live change notices; /api/docket/*, forwarded to the Docket service.
import { UPLOAD_MAX } from '@agentlab/core/docket';
import { notify as docketNotify } from '@agentlab/core/docket-notify';
import { serve, useContracts } from '@agentlab/platform/rpc/fastify';
import type { HubEvent } from '@agentlab/core/hub';
import { fromHost, headerOf, identify, keyBytes, type Viewer } from '@agentlab/platform/auth';
import { errorText } from '@agentlab/platform/utils/text';
import { Effect, Fiber, PubSub } from 'effect';
import { set, withLogger } from 'evlog/effect';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import { GET, POST } from './api.ts';
import { requestHost } from './cluster.ts';
import { resolveRoute, type Ctx } from '../features/display/index.ts';
import { notifyDocket } from '../features/inbox/index.ts';
import { changes } from '../features/overview/index.ts';
import { OPEN_T3, openT3, type Opened } from '../features/pairing/hub/index.ts';
import type { Hub } from '../entry/hub/hub.ts';
import { relayRoutes } from './relay.ts';
import { Forbidden, NotFound, type Json } from './routes.ts';
import type { View } from './screens/common.ts';
import { Refusal } from '../utils/answer.ts';
import { screensOf, type Told } from './upstream/changes.ts';
import { identityOf } from './upstream/docket.ts';
import { isRefused, json, sameOrigin, send, staticFile } from '../utils/http.ts';

export const EVENTS_EVERY = 2500; // ms between looks for changes on /api/events (screens no changes feed tells)
const EVENTS_GATHER_MS = 50; // the changes a feed tells within this go to a tab as one notice
export const EVENTS_FOR = 300_000; // ms a stream lasts before the browser reconnects (and the gate checks again)

export interface ServerOptions {
  eventsEvery?: number;
  eventsFor?: number;
  // the listener behind a one-person cluster's published port, where a request with no sign-in is that person's;
  // never the one the edge, Docket, companions and the channels services reach
  published?: boolean;
}

// Who is asking, or why not: the edge's X-Agentlab-User, trusted only with the gate's proof; on the published listener,
// the published port's one person when it has none.
export function viewerOf(
  h: Hub,
  req: FastifyRequest,
  published = false,
): { ok: true; viewer: Viewer } | { ok: false; why: string } {
  let key: Uint8Array | undefined;
  try {
    key = keyBytes(readFileSync(h.env.gateKey, 'utf8'));
  } catch {
    key = undefined; // no session key proves nothing: nobody gets in
  }
  const trust = { key, publishedOwner: published ? h.env.publishedOwner : '', allowNone: h.env.allowNone };
  return identify(h.cluster(), headerOf(req.headers), trust);
}

function ctxOf(h: Hub, req: FastifyRequest, viewer: Viewer): Ctx {
  return {
    cluster: h.cluster(),
    viewer,
    host: requestHost(headerOf(req.headers)('host')),
    display: h.display.load(),
  };
}

export function buildServer(h: Hub, opts: ServerOptions = {}): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 });
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  app.get('/health', (req, reply) => send(h, req, reply, 200, 'ok', 'text/plain'));
  // agentlab-local's relay: no sign-in, its own credentials (relay.ts)
  relayRoutes(app, h);
  // the published listener's requests reach Docket's own published listener: no other one takes them as its person
  const docket = opts.published ? (h.publishedDocket ?? h.docket) : h.docket;

  app.get('/api/events', async (req, reply) => {
    const who = viewerOf(h, req, opts.published);
    if (!who.ok) return json(h, req, reply, { ok: false, error: `not allowed: ${who.why}` }, 403);
    const v: View = { hub: h, ctx: ctxOf(h, req, who.viewer), identity: identityOf(headerOf(req.headers)), docket };
    return events(h, v, reply, opts);
  });

  // Docket's own API: the service finds the viewer from the same headers and the gate's proof itself
  // (an upload's body is the file: Docket's own limit, plus room)
  app.all('/api/docket/*', { bodyLimit: UPLOAD_MAX + 65536 }, async (req, reply) => {
    const who = viewerOf(h, req, opts.published);
    if (!who.ok) return json(h, req, reply, { ok: false, error: `not allowed: ${who.why}` }, 403);
    if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req))
      return json(h, req, reply, { ok: false, error: 'cross-site request refused' }, 403);
    const body = Buffer.isBuffer(req.body) && req.body.length ? new Uint8Array(req.body) : undefined;
    const out = await docket.forward(
      req.method,
      req.url,
      identityOf(headerOf(req.headers)),
      body,
      headerOf(req.headers)('if-none-match'),
      req.headers['content-type'],
    );
    reply.headers(out.headers);
    if (!out.etag) return send(h, req, reply, out.status, out.body, out.type, out.cache || 'no-store');
    // a versioned answer: the browser keeps it and asks again with If-None-Match, a 304 while it is the same
    void reply.header('ETag', out.etag);
    if (out.status === 304)
      return reply
        .code(304)
        .header('Cache-Control', 'private, no-cache')
        .header('Vary', 'Accept-Encoding')
        .header('X-Hub-Build', h.build)
        .send();
    return send(h, req, reply, out.status, out.body, out.type, 'private, no-cache');
  });

  const api = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const method = req.method === 'POST' ? 'POST' : 'GET';
    if (method === 'POST' && !sameOrigin(req))
      return json(h, req, reply, { ok: false, error: 'cross-site request refused' }, 403);
    const who = viewerOf(h, req, opts.published);
    if (!who.ok) return json(h, req, reply, { ok: false, error: `not allowed: ${who.why}` }, 403);
    const v: View = { hub: h, ctx: ctxOf(h, req, who.viewer), identity: identityOf(headerOf(req.headers)), docket };
    const url = new URL(req.url, 'http://hub');
    const path = url.pathname.replace(/\/+$/, '');
    let input: Json;
    if (method === 'GET') input = Object.fromEntries(url.searchParams);
    else {
      try {
        const raw =
          Buffer.isBuffer(req.body) && req.body.length ? (JSON.parse(req.body.toString('utf8')) as unknown) : {};
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('a JSON object, please');
        input = raw as Json;
      } catch (error) {
        return json(h, req, reply, { ok: false, error: errorText(error) }, 400);
      }
    }
    let out: unknown;
    try {
      const [handler, groups] = resolveRoute(method === 'GET' ? GET : POST, v.ctx, method, path);
      out = await handler(v, groups, input);
    } catch (error) {
      const fail = (code: number, why: string): FastifyReply =>
        json(h, req, reply, method === 'GET' ? { error: why } : { ok: false, error: why }, code);
      if (error instanceof Forbidden) return fail(403, 'not yours');
      if (error instanceof NotFound) return fail(404, 'not found');
      if (error instanceof Refusal || isRefused(error)) return fail(400, errorText(error));
      h.log.error(`${method} ${path} failed:`, error);
      return fail(500, 'Something went wrong on the hub.');
    }
    return json(h, req, reply, method === 'GET' ? out : { ok: true, message: out });
  };
  // "Open T3": a navigation to the agent's T3, signed in on the way (t3open.ts), so a redirect, never JSON
  app.get('/api/agents/:agent/t3', async (req, reply) => {
    const text = (code: number, why: string) => send(h, req, reply, code, why, 'text/plain; charset=utf-8');
    const who = viewerOf(h, req, opts.published);
    if (!who.ok) return text(403, `Not allowed (${who.why}).`);
    // another site's page may not pair this browser: only the hub's own pages, or an address typed in
    const site = headerOf(req.headers)('sec-fetch-site');
    if (site !== undefined && site !== 'same-origin' && site !== 'none')
      return text(403, 'Cross-site request refused.');
    const v: View = { hub: h, ctx: ctxOf(h, req, who.viewer), identity: identityOf(headerOf(req.headers)), docket };
    const url = new URL(req.url, 'http://hub');
    const agent = url.pathname.split('/')[3] ?? '';
    let opened: Opened;
    try {
      resolveRoute([OPEN_T3], v.ctx, 'GET', url.pathname.replace(/\/+$/, ''));
      const forwarded = (headerOf(req.headers)('x-forwarded-for') ?? '').split(',')[0]?.trim();
      opened = await openT3(v, agent, url.searchParams.get('to') ?? '/', {
        cookie: headerOf(req.headers)('cookie') ?? '',
        userAgent: headerOf(req.headers)('user-agent') ?? '',
        ip: forwarded || req.ip,
      });
    } catch (error) {
      if (error instanceof Forbidden) return text(403, 'Not yours.');
      if (error instanceof NotFound) return text(404, 'Not found.');
      h.log.error('opening T3 failed:', error);
      return text(500, 'Something went wrong on the hub.');
    }
    if (opened.cookies.length) void reply.header('Set-Cookie', opened.cookies);
    return reply
      .code(302)
      .header('Location', opened.location)
      .header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Hub-Build', h.build)
      .send();
  });
  app.get('/api/*', api);
  app.post('/api/*', api);

  app.get('/*', (req, reply) => {
    const who = viewerOf(h, req, opts.published);
    if (!who.ok) return send(h, req, reply, 403, `Not allowed (${who.why}).`, 'text/plain; charset=utf-8');
    return staticFile(h, req, reply, new URL(req.url, 'http://hub').pathname);
  });
  return app;
}

// Server-sent change notices: the names of the viewer's screens that changed, so the page refetches only those. What a
// service's changes feed says (Docket's) is told as it comes; the screens without one yet are looked at every
// EVENTS_EVERY, and a comment line keeps quiet connections open. The first notice names the app's build. It ends after
// EVENTS_FOR and the browser reconnects, so the sign-in is checked again. One wide event per stream.
function events(h: Hub, v: View, reply: FastifyReply, opts: ServerOptions): FastifyReply {
  const every = opts.eventsEvery ?? EVENTS_EVERY;
  const raw = reply.raw;
  reply.hijack();
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no', // a proxy passes each notice on at once
    'X-Hub-Build': h.build,
  });
  const data = (event: HubEvent) => `data: ${JSON.stringify(event)}\n\n`;
  raw.write(`retry: 3000\n\n${data({ changed: [], build: h.build })}`);
  let told = 0;
  let looked = 0;
  // a burst of changes (a bulk edit writes a row per issue) goes out as one notice
  const fromFeeds = (sub: PubSub.Subscription<Told>) =>
    Effect.gen(function* tell() {
      const batch = [yield* PubSub.take(sub)];
      yield* Effect.sleep(EVENTS_GATHER_MS);
      batch.push(...(yield* PubSub.takeUpTo(sub, Number.MAX_SAFE_INTEGER)));
      const changed = [...new Set(batch.flatMap((t) => screensOf(t, v.ctx.viewer.email)))];
      if (!changed.length) return;
      told++;
      raw.write(data({ changed }));
    });
  let seen: Record<string, string> | undefined;
  const look = Effect.tryPromise({
    try: async () => {
      // the cluster and display settings as they are now: someone's access can change while their tab is open
      const ctx = { ...v.ctx, cluster: h.cluster(), display: h.display.load() };
      const fresh = await changes({ ...v, ctx });
      const changed = seen ? Object.keys(fresh).filter((k) => seen?.[k] !== fresh[k]) : [];
      seen = fresh;
      if (changed.length) looked++;
      raw.write(changed.length ? data({ changed }) : ': quiet\n\n');
    },
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        h.log.warn('a look for changes failed:', error);
        raw.write(': quiet\n\n');
      }),
    ),
  );
  const stream = Effect.scoped(
    Effect.gen(function* follow() {
      const sub = yield* h.changes.subscribe;
      yield* Effect.forkScoped(Effect.forever(fromFeeds(sub)));
      return yield* Effect.forever(Effect.andThen(look, Effect.sleep(every)));
    }),
  ).pipe(
    Effect.raceFirst(Effect.sleep(opts.eventsFor ?? EVENTS_FOR)),
    Effect.ensuring(Effect.suspend(() => set({ events: { told, looked } }))),
    withLogger('hub.events'),
  );
  const fiber = Effect.runFork(
    Effect.ensuring(
      stream,
      Effect.sync(() => raw.end()),
    ),
  );
  raw.on('close', () => {
    Effect.runFork(Fiber.interrupt(fiber));
  });
  return reply;
}

// The hub's internal API (port 8081; the edge never routes to it): the Docket service's notices for people, each one
// push to their devices and a row on Home until they read it. The hub also sits on every agent network, so with
// `docketHost` only requests from that host's addresses are heard: an agent can't push to anyone's phone.
export function buildInternal(h: Hub, docketHost?: string): FastifyInstance {
  const app = Fastify({ logger: false });
  useContracts(app);
  app.get('/health', () => 'ok');
  if (docketHost) {
    app.addHook('onRequest', async (req, reply) => {
      if (req.url === '/health') return;
      if (!(await fromHost(req.socket.remoteAddress, docketHost))) {
        return reply.code(403).send({ ok: false, error: 'only the Docket service sends notices' });
      }
    });
  }
  serve(app, docketNotify, async (input) => {
    await notifyDocket(h, input);
    return { ok: true as const };
  });
  return app;
}
