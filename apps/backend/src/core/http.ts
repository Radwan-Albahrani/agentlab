// What routes and clients share over HTTP: the hub's replies (headers, gzip, the web app's files, the checks every
// route makes), Docket's ETag check, the requests the gate makes to Cloudflare Access and an app's listening port.
// `Http` is the service; the plain functions are what the code that is not on Effect yet calls.
import { ListenError, FetchError } from '@agentlab/platform/io/errors';
import { request } from '@agentlab/platform/io/http';
import { Context, Effect, Fiber, Layer } from 'effect';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { NoKeys } from './errors.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { gzipSync } from 'node:zlib';

// What a reply reads of the web app it serves: its build and its built files.
export interface Shell {
  readonly build: string;
  readonly static: string;
}

// The web app's build, from the meta tag its build writes into index.html: an open page that sees another one on
// /api/events or X-Hub-Build knows a newer app is out. '' when no app is built (tests, a backend run on its own).
export function buildId(staticDir: string): string {
  let html: string;
  try {
    html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  } catch {
    return '';
  }
  const m = /<meta name="hub-build" content="([^"]+)"/.exec(html);
  return m?.[1] ?? createHash('sha256').update(html).digest('hex').slice(0, 12);
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', // the installable app's manifest
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

function textual(type: string): boolean {
  return type.startsWith('text/') || ['json', 'javascript', 'svg'].some((t) => type.includes(t));
}

function takesGzip(req: FastifyRequest): boolean {
  return String(req.headers['accept-encoding'] ?? '').includes('gzip');
}

// One reply with the hub's headers: gzip for a text body over 1 KB a client takes it for (or a body gzipped at build
// time), never cached unless asked, never framed, and the app's build on every reply.
export function send(
  h: Shell,
  req: FastifyRequest,
  reply: FastifyReply,
  code: number,
  body: string | Uint8Array,
  type = 'application/json',
  cache = 'no-store',
  gzipped = false,
): FastifyReply {
  let bytes = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body);
  const text = textual(type);
  const zipped = gzipped || (text && bytes.length > 1024 && takesGzip(req));
  if (zipped && !gzipped) bytes = gzipSync(bytes, { level: 6 });
  reply.code(code).header('Content-Type', type);
  if (text) reply.header('Vary', 'Accept-Encoding');
  if (zipped) reply.header('Content-Encoding', 'gzip');
  return reply
    .header('Content-Length', String(bytes.length))
    .header('Cache-Control', cache)
    .header('X-Content-Type-Options', 'nosniff')
    .header('X-Frame-Options', 'DENY')
    .header('X-Hub-Build', h.build) // the polling page's way to see a newer app
    .send(bytes);
}

export function json(h: Shell, req: FastifyRequest, reply: FastifyReply, value: unknown, code = 200): FastifyReply {
  return send(h, req, reply, code, JSON.stringify(value ?? null));
}

export function staticFile(h: Shell, req: FastifyRequest, reply: FastifyReply, path: string): FastifyReply {
  const root = h.static;
  let file = '';
  try {
    const real = realpathSync(join(root, path.replace(/^\/+/, '')));
    if (real.startsWith(realpathSync(root) + sep) && statSync(real).isFile()) file = real;
  } catch {
    file = '';
  }
  if (file) {
    const cache = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    const type = TYPES[extname(file)] ?? 'application/octet-stream';
    // the build gzips the bundle once, so a request never compresses a megabyte of script
    const zipped = existsSync(`${file}.gz`) && takesGzip(req);
    return send(h, req, reply, 200, readFileSync(zipped ? `${file}.gz` : file), type, cache, zipped);
  }
  if (path.startsWith('/assets/')) return send(h, req, reply, 404, 'not found', 'text/plain');
  let index: Buffer;
  try {
    index = readFileSync(join(root, 'index.html'));
  } catch {
    return send(h, req, reply, 404, 'The web app is not built.', 'text/plain');
  }
  return send(h, req, reply, 200, index, 'text/html; charset=utf-8', 'no-cache');
}

// A refusal from a module that has its own (config.db's, the policy's).
export function isRefused(error: unknown): boolean {
  return error instanceof Error && error.name === 'Refused';
}

// A POST from another site's page is refused: its Origin must be this host.
export function sameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// Whether an If-None-Match names this version (weak or strong, alone or in a list).
export function unchanged(asked: string | undefined, version: string): boolean {
  if (!asked) return false;
  return asked.split(',').some((tag) => tag.trim().replace(/^W\//, '') === `"${version}"` || tag.trim() === '*');
}

const TIMEOUT_MS = 10_000; // each outgoing request, at most

export type Fetch = (url: string) => Promise<unknown>;
export type Post = (url: string, form: Record<string, string>, headers: Record<string, string>) => Promise<unknown>;
export type FetchKeys = (team: string) => Promise<unknown>; // the JWKS's `keys`

// An upstream that answered with an error status.
export class HttpStatus extends Error {
  override readonly name = 'HttpStatus';
  readonly status: number;

  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

type Failed = HttpStatus | FetchError;

// What a request answered, as JSON: an error status is an HttpStatus, a request or body that failed a FetchError.
const answered = (url: string, request: Effect.Effect<Response, FetchError>): Effect.Effect<unknown, Failed> =>
  Effect.gen(function* answering() {
    const res = yield* request;
    if (!res.ok) return yield* Effect.fail(new HttpStatus(res.status));
    return yield* Effect.tryPromise({
      try: () => res.json(),
      catch: (cause) => new FetchError({ url, cause }),
    });
  });

export interface HttpApi {
  send: typeof send;
  json: typeof json;
  staticFile: typeof staticFile;
  isRefused: typeof isRefused;
  sameOrigin: typeof sameOrigin;
  unchanged: typeof unchanged;
  // the one place a request's Effect is run as the promise Fastify answers with
  run<A, E>(work: Effect.Effect<A, E>): Promise<A>;
  // `work` on its own fiber (a stream a request leaves open); what it returns interrupts it
  fork<A, E>(work: Effect.Effect<A, E>): () => void;
  getJson(url: string): Effect.Effect<unknown, Failed>;
  postForm(url: string, form: Record<string, string>, headers: Record<string, string>): Effect.Effect<unknown, Failed>;
  // the public keys Cloudflare Access signs the team's tokens with
  fetchKeys(team: string): Effect.Effect<unknown, Failed | NoKeys>;
  // the app listening on a port (host, port) or a unix socket (path)
  serve(app: Listening, where: { host?: string; port?: number; path?: string }): Effect.Effect<void, ListenError>;
}

// What `serve` needs of a Fastify app.
export interface Listening {
  listen(options: { host?: string; port?: number; path?: string }): Promise<unknown>;
}

export class Http extends Context.Service<Http, HttpApi>()('agentlab/Http') {
  static make(): HttpApi {
    const getJson = (url: string): Effect.Effect<unknown, Failed> =>
      answered(url, request(url, { signal: AbortSignal.timeout(TIMEOUT_MS) }));
    return {
      send,
      json,
      staticFile,
      isRefused,
      sameOrigin,
      unchanged,
      run: (work) => Effect.runPromise(work),
      fork: (work) => {
        const fiber = Effect.runFork(work);
        return () => {
          Effect.runFork(Fiber.interrupt(fiber));
        };
      },
      getJson,
      postForm: (url, form, headers) =>
        answered(
          url,
          request(url, {
            method: 'POST',
            headers,
            body: new URLSearchParams(form).toString(),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          }),
        ),
      fetchKeys: (team) =>
        Effect.gen(function* keys() {
          const body = (yield* getJson(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`)) as {
            keys?: unknown;
          };
          if (!Array.isArray(body.keys)) return yield* Effect.fail(new NoKeys());
          return body.keys as unknown;
        }),
      serve: (app, where) =>
        Effect.tryPromise({
          try: () => app.listen(where),
          catch: (cause) => new ListenError({ port: where.port ?? where.path ?? 0, cause }),
        }).pipe(Effect.asVoid),
    };
  }

  static layer: Layer.Layer<Http> = Layer.sync(Http, () => Http.make());
}

const http = Http.make();

// A request's failure as it always was thrown: the HttpStatus, or the error the request itself failed with.
const thrown = (error: Failed | NoKeys): unknown => (error instanceof FetchError ? error.cause : error);

export const getJson = (url: string): Promise<unknown> => Effect.runPromise(Effect.mapError(http.getJson(url), thrown));

export const postForm = (
  url: string,
  form: Record<string, string>,
  headers: Record<string, string>,
): Promise<unknown> => Effect.runPromise(Effect.mapError(http.postForm(url, form, headers), thrown));

export const fetchKeys = (team: string): Promise<unknown> =>
  Effect.runPromise(Effect.mapError(http.fetchKeys(team), thrown));
