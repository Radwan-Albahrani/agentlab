// The hub's replies: its headers, gzip, the web app's files, and the checks every route shares.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Hub } from '../hub.ts';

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
  h: Hub,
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

export function json(h: Hub, req: FastifyRequest, reply: FastifyReply, value: unknown, code = 200): FastifyReply {
  return send(h, req, reply, code, JSON.stringify(value ?? null));
}

export function staticFile(h: Hub, req: FastifyRequest, reply: FastifyReply, path: string): FastifyReply {
  const root = h.env.static;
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
