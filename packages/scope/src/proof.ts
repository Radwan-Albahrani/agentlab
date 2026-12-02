// X-Agentlab-Proof '<expiry>.<HMAC>': the gate signs who it let in, the hub checks it. One implementation for both.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const TTL = 120; // s a proof stays valid
const LABEL = 'agentlab proof v1';
const HEX = /^(?:\s*[0-9a-fA-F]{2})*\s*$/;

// A separate key per use, so a cookie key can never verify a proof or the reverse.
export function derive(key: Uint8Array, label: string): Buffer {
  return createHmac('sha256', key).update(label).digest();
}

// session.key's text as a key: hex, else its own bytes; '' is no key.
export function keyBytes(text: string): Uint8Array {
  const trimmed = text.trim();
  if (HEX.test(trimmed)) return Buffer.from(trimmed.replace(/\s/g, ''), 'hex');
  return Buffer.from(trimmed, 'utf8');
}

function mac(key: Uint8Array, user: string, admin: string, agent: string, exp: string): string {
  return createHmac('sha256', derive(key, LABEL)).update(`${user}\n${admin}\n${agent}\n${exp}`).digest('base64url');
}

function nowSeconds(): number {
  return Date.now() / 1000;
}

// The proof for the gate's answer (X-Agentlab-User, -Admin, -Agent), valid for TTL seconds.
export function proof(key: Uint8Array, user: string, admin: string, agent: string, now = nowSeconds()): string {
  const exp = String(Math.trunc(now) + TTL);
  return `${exp}.${mac(key, user, admin, agent, exp)}`;
}

// Whether `value` is an unexpired proof under `key` for exactly this answer.
export function check(
  key: Uint8Array,
  value: string,
  user: string,
  admin: string,
  agent: string,
  now = nowSeconds(),
): boolean {
  const dot = value.indexOf('.');
  const exp = dot < 0 ? value : value.slice(0, dot);
  const given = dot < 0 ? '' : value.slice(dot + 1);
  if (key.length === 0 || !/^\d+$/.test(exp) || Number(exp) < now) return false;
  const want = Buffer.from(mac(key, user, admin, agent, exp));
  const got = Buffer.from(given);
  return got.length === want.length && timingSafeEqual(got, want);
}
