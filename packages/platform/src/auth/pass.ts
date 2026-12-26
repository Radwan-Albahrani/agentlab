// A short-lived pass '<expiry>.<HMAC>' for one path, under a key only this process has: it lets the hub send a browser
// from one of its own addresses to another.
import { createHmac, randomBytes } from 'node:crypto';
import { sameKey } from './keys.ts';

const KEY = randomBytes(32);
const TTL_MS = 30_000;

const mac = (path: string, until: number): string =>
  createHmac('sha256', KEY).update(`${until} ${path}`).digest('base64url');

export function pathPass(path: string, now = Date.now()): string {
  const until = now + TTL_MS;
  return `${until}.${mac(path, until)}`;
}

// Whether `pass` was made here for this path and is still good.
export function validPathPass(pass: string, path: string, now = Date.now()): boolean {
  const [until = '', given = ''] = pass.split('.', 2);
  return Number(until) > now && sameKey(given, mac(path, Number(until)));
}
