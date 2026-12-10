// What this computer says to the hub's relay (apps/backend/src/features/computers): pair once with the command's code, report the
// tunnel's address now and then, forget itself. Nothing but the pairing code and the token goes over it.
import { forgetPath, mcpPath, PAIR_PATH, reportPath } from '@agentlab/core/local-rules';
import { Paired, type PairRequest, type ReportRequest } from '@agentlab/core/local';
import type { Config } from '@/utils/config.ts';
import { errorText } from '@agentlab/platform/utils/text';

export class HubRefused extends Error {
  readonly status: number; // 0 when the hub did not answer at all

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

// a relay address given by hand: https only (http only for a hub on this computer), no path
export function relayOrigin(given: string): string | undefined {
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(given) ? given : `https://${given}`);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

async function send(hub: string, path: string, body: unknown, token = ''): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${hub}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new HubRefused(`the hub at ${hub} did not answer: ${errorText(e)}`, 0);
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (res.ok) return json;
  const said = (json as { error?: { message?: string } } | undefined)?.error?.message;
  throw new HubRefused(said ?? `the hub answered ${res.status}`, res.status);
}

export async function pair(hub: string, request: PairRequest): Promise<Paired> {
  return Paired.parse(await send(hub, PAIR_PATH, request));
}

export async function report(c: Config, request: ReportRequest): Promise<void> {
  await send(c.hub, reportPath(c.id), request, c.token);
}

export async function forget(c: Config): Promise<void> {
  await send(c.hub, forgetPath(c.id), {}, c.token);
}

// The connector address the agent uses: the hub's, never the tunnel's.
export const connectorAddress = (c: Config): string => `${c.hub}${mcpPath(c.id)}`;
