// The gate's own outgoing requests to Cloudflare Access: each one ten seconds at most.
import { SignInError } from '../errors.ts';

const TIMEOUT_MS = 10_000;

export type Fetch = (url: string) => Promise<unknown>;
export type Post = (url: string, form: Record<string, string>, headers: Record<string, string>) => Promise<unknown>;
export type FetchKeys = (team: string) => Promise<unknown>; // the JWKS's `keys`

export async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function postForm(
  url: string,
  form: Record<string, string>,
  headers: Record<string, string>,
): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new SignInError({ why: `token endpoint answered HTTP ${res.status}` });
  return res.json();
}

export async function fetchKeys(team: string): Promise<unknown> {
  const res = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { keys?: unknown };
  if (!Array.isArray(body.keys)) throw new Error('no keys in the answer');
  return body.keys;
}
