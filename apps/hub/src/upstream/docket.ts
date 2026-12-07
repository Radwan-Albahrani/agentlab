// The Docket service (contracts' `docket`, http://docket:8080 on network agentlab-docket). People reach it only
// through the hub, which forwards /api/docket/* as it came with the edge's identity headers and the gate's proof: the
// service finds the viewer itself, so a hub bug can't widen anyone's view.
import { client, type Client } from '@agentlab/contracts';
import { docket, type RESUME_WORDS } from '@agentlab/contracts/docket';

export const IDENTITY = ['x-agentlab-user', 'x-agentlab-admin', 'x-agentlab-agent', 'x-agentlab-proof'] as const;
export const FORWARD_TIMEOUT_MS = 60_000;

export interface DocketNeeds {
  waiting: number; // issues whose run waits on the viewer's OK (a plan, a merge, a start, a question)
  unread: number; // mentions, replies, assignments and invitations they haven't read
  unreadAt: number | null;
  failed: number; // the viewer's agents' Docket jobs that ran out of tries
  stuck: number; // their agents' runs queued with nothing holding them
  resumes: { issue: string; board: string; stage: 'failed' | 'stopped'; kind: keyof typeof RESUME_WORDS }[]; // runs to resume
  version: string; // changes whenever anything in Docket does
}

export const NEEDS_FRESH = 1_000; // ms: one look serves a pass's menu, Home and live check

// A file's headers Docket sets that reach the browser as they are (how it is shown, how long it is kept).
export const FILE_HEADERS = ['content-disposition', 'content-security-policy', 'cross-origin-resource-policy'] as const;

export interface Forwarded {
  status: number;
  type: string;
  body: Uint8Array;
  etag: string; // '' : none
  cache: string; // Docket's Cache-Control ('' : none, so not kept)
  headers: Record<string, string>; // FILE_HEADERS Docket set
}

export class Docket {
  readonly base: string;
  private readonly fetcher: typeof fetch;
  private readonly looked = new Map<string, [number, Promise<DocketNeeds | null>]>(); // viewer -> (when asked, answer)

  constructor(base: string, fetcher: typeof fetch = fetch) {
    this.base = base;
    this.fetcher = fetcher;
  }

  private api(identity: Record<string, string>): Client<typeof docket> {
    return client(docket, { base: this.base, headers: identity, timeoutMs: 10_000, fetch: this.fetcher });
  }

  // Home's Docket rows for the viewer the identity headers prove; null when Docket doesn't answer (Home goes on).
  needs(identity: Record<string, string>): Promise<DocketNeeds | null> {
    const who = JSON.stringify(identity);
    const kept = this.looked.get(who);
    if (kept && performance.now() - kept[0] < NEEDS_FRESH) return kept[1];
    const asked = this.api(identity)
      .needs({})
      .catch(() => null);
    this.looked.set(who, [performance.now(), asked]);
    for (const [k, [at]] of this.looked) if (performance.now() - at >= NEEDS_FRESH) this.looked.delete(k);
    return asked;
  }

  // One request to /api/docket/*, passed on with only the identity headers, the body's type (JSON unless said) and
  // the page's If-None-Match.
  async forward(
    method: string,
    pathAndQuery: string,
    identity: Record<string, string>,
    body?: Uint8Array,
    ifNoneMatch?: string,
    type = 'application/json',
  ): Promise<Forwarded> {
    try {
      const res = await this.fetcher(this.base + pathAndQuery, {
        method,
        headers: {
          ...identity,
          ...(body ? { 'content-type': type } : {}),
          ...(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
        },
        ...(body ? { body } : {}),
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
      const headers: Record<string, string> = {};
      for (const name of FILE_HEADERS) {
        const value = res.headers.get(name);
        if (value) headers[name] = value;
      }
      return {
        status: res.status,
        type: res.headers.get('content-type') ?? 'application/json',
        body: new Uint8Array(await res.arrayBuffer()),
        etag: res.headers.get('etag') ?? '',
        cache: res.headers.get('cache-control') ?? '',
        headers,
      };
    } catch {
      const said = JSON.stringify({ error: 'Docket is not reachable right now.' });
      const body = new TextEncoder().encode(said);
      return { status: 502, type: 'application/json', body, etag: '', cache: '', headers: {} };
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
