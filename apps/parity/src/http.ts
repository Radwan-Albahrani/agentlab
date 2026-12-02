// One request sent to both builds, each answer reduced to what a caller depends on: the status, the headers that
// carry meaning (type, redirect, agentlab's own), cookies without their random values, and the parsed body.
import type { Call, Input } from '@agentlab/contracts';

export type Target = string | { base: string; unix: string }; // a base URL, or a unix socket with the URL to ask for

export interface RequestSpec {
  method?: string; // GET unless a body is given (then POST)
  path: string; // with its query
  headers?: Record<string, string>;
  json?: unknown;
  body?: string; // a raw body, sent as is (form posts, broken JSON)
  timeoutMs?: number;
}

export interface Cookie {
  name: string;
  value: string; // '<set>' or '' (empty or expired: cleared); values are random (Fernet), so only that compares
  attributes: Record<string, string | true>; // lower-cased names; expires is reduced to whether it is in the past
}

export interface Exchange {
  status: number;
  headers: Record<string, string>;
  cookies: Cookie[];
  body: unknown; // parsed JSON when the answer says JSON, else the text
}

export interface ExchangeOptions {
  headers?: readonly string[]; // the headers to keep (lower case); default DEFAULT_HEADERS and x-agentlab-*
}

// What a caller or a browser acts on: the type, the redirect, and the security headers the Python parts send.
export const DEFAULT_HEADERS: readonly string[] = [
  'content-type',
  'location',
  'cache-control',
  'x-content-type-options',
  'x-frame-options',
  'content-security-policy',
  'www-authenticate',
];

export function parseCookie(line: string, now = Date.now()): Cookie {
  const [pair = '', ...rest] = line.split(';').map((s) => s.trim());
  const eq = pair.indexOf('=');
  const name = eq < 0 ? pair : pair.slice(0, eq);
  const raw = eq < 0 ? '' : pair.slice(eq + 1).replace(/^"|"$/g, '');
  const attributes: Record<string, string | true> = {};
  for (const part of rest) {
    if (!part) continue;
    const i = part.indexOf('=');
    const key = (i < 0 ? part : part.slice(0, i)).toLowerCase();
    const value = i < 0 ? true : part.slice(i + 1);
    if (key === 'expires' && typeof value === 'string') attributes[key] = Date.parse(value) <= now ? 'past' : 'future';
    else if (key === 'samesite' && typeof value === 'string') attributes[key] = value.toLowerCase();
    else attributes[key] = value;
  }
  // a cookie that expires on arrival is cleared, whatever placeholder value it carries ("deleted", "x")
  const maxAge = attributes['max-age'];
  const cleared = attributes['expires'] === 'past' || (typeof maxAge === 'string' && Number(maxAge) <= 0);
  return { name, value: raw && !cleared ? '<set>' : '', attributes };
}

function mediaType(value: string): string {
  return (value.split(';')[0] ?? '').trim().toLowerCase();
}

export async function reduce(res: Response, opts: ExchangeOptions = {}): Promise<Exchange> {
  const keep = opts.headers ?? DEFAULT_HEADERS;
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    const k = key.toLowerCase();
    if (k === 'set-cookie') return;
    if (keep.includes(k) || (!opts.headers && k.startsWith('x-agentlab-'))) {
      headers[k] = k === 'content-type' ? mediaType(value) : value;
    }
  });
  const cookies = res.headers
    .getSetCookie()
    .map((line) => parseCookie(line))
    .sort((a, b) => a.name.localeCompare(b.name));
  const text = await res.text();
  let body: unknown = text;
  if (mediaType(res.headers.get('content-type') ?? '').includes('json')) {
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text; // a JSON type with a body that isn't: compared as text, so the difference shows
    }
  }
  return { status: res.status, headers, cookies, body };
}

export async function exchange(target: Target, req: RequestSpec, opts: ExchangeOptions = {}): Promise<Exchange> {
  const base = typeof target === 'string' ? target : target.base;
  const headers: Record<string, string> = { ...req.headers };
  let body: string | undefined = req.body;
  if (req.json !== undefined) {
    body = JSON.stringify(req.json);
    headers['content-type'] ??= 'application/json';
  }
  const res = await fetch(base + req.path, {
    method: req.method ?? (body === undefined ? 'GET' : 'POST'),
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(req.timeoutMs ?? 30_000),
    ...(body === undefined ? {} : { body }),
    ...(typeof target === 'string' ? {} : { unix: target.unix }),
  });
  return reduce(res, opts);
}

export interface Both {
  python: Exchange;
  ts: Exchange;
}

// The same request to both builds, one after the other (Python first), so state changes happen in the same order.
export async function both(
  targets: { python: Target; ts: Target },
  req: RequestSpec,
  opts: ExchangeOptions = {},
): Promise<Both> {
  const python = await exchange(targets.python, req, opts);
  const ts = await exchange(targets.ts, req, opts);
  return { python, ts };
}

// The request a contract call makes (GET: the input as the query; POST: as the JSON body), for a case that sends the
// TS contract's call to both builds; a Python route at another path is given with `path`.
export function callRequest<C extends Call>(
  spec: C,
  input: Input<C>,
  headers: Record<string, string> = {},
): RequestSpec {
  const parsed: unknown = spec.input.parse(input);
  if (spec.method === 'POST') return { method: 'POST', path: spec.path, headers, json: parsed };
  // the query exactly as the contracts client builds it: empty values left out, anything but a scalar refused
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries((parsed ?? {}) as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') params.set(k, v);
    else if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') params.set(k, v.toString());
    else throw new Error(`${k}: a GET call's input is flat`);
  }
  const q = params.toString();
  return { method: 'GET', path: spec.path + (q ? `?${q}` : ''), headers };
}
