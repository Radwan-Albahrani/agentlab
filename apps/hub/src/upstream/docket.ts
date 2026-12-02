// The Docket service (contracts' `docket`, http://docket:8080 on network agentlab-docket). People reach it only
// through the hub, which forwards /api/docket/* as it came with the edge's identity headers and the gate's proof: the
// service finds the viewer itself, so a hub bug can't widen anyone's view.
import { client, type Client } from '@agentlab/contracts';
import { docket } from '@agentlab/contracts/docket';

export const IDENTITY = ['x-agentlab-user', 'x-agentlab-admin', 'x-agentlab-agent', 'x-agentlab-proof'] as const;
export const FORWARD_TIMEOUT_MS = 60_000;

export interface DocketNeeds {
  waiting: number; // issues whose run waits on the viewer's OK (a plan, a merge, a start, a question)
  unread: number; // mentions, replies, assignments and invitations they haven't read
  unreadAt: number | null;
  failed: number; // the viewer's agents' Docket jobs that ran out of tries
}

export interface Forwarded {
  status: number;
  type: string;
  body: Uint8Array;
}

export class Docket {
  readonly base: string;
  private readonly fetcher: typeof fetch;

  constructor(base: string, fetcher: typeof fetch = fetch) {
    this.base = base;
    this.fetcher = fetcher;
  }

  private api(identity: Record<string, string>): Client<typeof docket> {
    return client(docket, { base: this.base, headers: identity, timeoutMs: 10_000, fetch: this.fetcher });
  }

  // Home's Docket rows for the viewer the identity headers prove; null when Docket doesn't answer (Home goes on).
  async needs(identity: Record<string, string>): Promise<DocketNeeds | null> {
    try {
      return await this.api(identity).needs({});
    } catch {
      return null;
    }
  }

  // One request to /api/docket/*, passed on with only the identity headers and the body's type.
  async forward(
    method: string,
    pathAndQuery: string,
    identity: Record<string, string>,
    body?: Uint8Array,
  ): Promise<Forwarded> {
    try {
      const res = await this.fetcher(this.base + pathAndQuery, {
        method,
        headers: { ...identity, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body } : {}),
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
      return {
        status: res.status,
        type: res.headers.get('content-type') ?? 'application/json',
        body: new Uint8Array(await res.arrayBuffer()),
      };
    } catch {
      const said = JSON.stringify({ error: 'Docket is not reachable right now.' });
      return { status: 502, type: 'application/json', body: new TextEncoder().encode(said) };
    }
  }
}

// The identity headers of a request, as the edge set them (it strips any a client sent).
export function identityOf(header: (name: string) => string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of IDENTITY) {
    const value = header(name);
    if (value !== undefined) out[name] = value;
  }
  return out;
}
