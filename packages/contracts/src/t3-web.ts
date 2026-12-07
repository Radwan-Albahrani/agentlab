// A browser's sign-in to an agent's T3 web app, done the way T3's own pairing page does it: T3 keeps a browser's session
// in an HttpOnly cookie on its origin, answers whether that cookie is signed in, and trades a one-time pairing
// credential for a new one. Whoever serves a page on T3's host (the gate on the cluster domain, the hub beside a
// published T3 port: cookies ignore ports) checks the browser's cookie and, when it isn't signed in, pairs it on the
// way, so the credential never reaches the browser.
import { z } from 'zod';

export const T3_PORT = 3773; // T3 inside an agent
export const TIMEOUT_MS = 3_000;
const SESSION_COOKIE = /^t3_session_[\w-]+$/; // t3_session_<port>_<server>: one per T3, so several agents' never mix

const Session = z.object({ authenticated: z.boolean() });

export interface Browser {
  cookie: string; // its Cookie header
  userAgent: string;
  ip: string; // T3 lists the device with it
}

export interface Io {
  fetch?: typeof fetch; // tests: a fake T3
  timeoutMs?: number;
}

function named(cookie: string): boolean {
  return SESSION_COOKIE.test(cookie.slice(0, cookie.indexOf('=')).trim());
}

// The browser's T3 session cookies alone, as a Cookie header ('' when it has none).
export function sessionCookies(header: string): string {
  return header
    .split(';')
    .map((c) => c.trim())
    .filter(named)
    .join('; ');
}

// Whether T3 at `base` takes this browser's session cookie.
export async function signedIn(base: string, cookie: string, io: Io = {}): Promise<boolean> {
  const only = sessionCookies(cookie);
  if (!only) return false;
  const r = await (io.fetch ?? fetch)(`${base}/api/auth/session`, {
    headers: { cookie: only },
    signal: AbortSignal.timeout(io.timeoutMs ?? TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`T3 answered ${r.status}`);
  return Session.parse(await r.json()).authenticated;
}

// The session cookie T3 answers a redeemed one-time credential with, as Set-Cookie values.
export async function redeem(base: string, credential: string, browser: Browser, io: Io = {}): Promise<string[]> {
  const r = await (io.fetch ?? fetch)(`${base}/api/auth/browser-session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': browser.userAgent, 'x-forwarded-for': browser.ip },
    body: JSON.stringify({ credential }),
    signal: AbortSignal.timeout(io.timeoutMs ?? TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`T3 refused the pairing (${r.status})`);
  const cookies = r.headers.getSetCookie().filter(named);
  if (!cookies.length) throw new Error('T3 paired without a session cookie');
  return cookies;
}

// [] when the browser is signed in to T3 already, else the Set-Cookie of a session paired now with a credential from
// `mint` (a one-time T3 pairing credential, made for this one browser).
export async function signIn(base: string, browser: Browser, mint: () => Promise<string>, io: Io = {}) {
  if (await signedIn(base, browser.cookie, io)) return [];
  return redeem(base, await mint(), browser, io);
}
