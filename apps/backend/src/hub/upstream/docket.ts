// The Docket service (contracts' `docket`, http://docket:8080 on network agentlab-docket). People reach it only
// through the hub, which forwards /api/docket/* as it came with the edge's identity headers and the gate's proof: the
// service finds the viewer itself, so a hub bug can't widen anyone's view.
import { client, type Client, type Output } from '@agentlab/core';
import { docket } from '@agentlab/core/docket';
import type { Kept } from '@/features/overview/index.ts';

export const IDENTITY = ['x-agentlab-user', 'x-agentlab-admin', 'x-agentlab-agent', 'x-agentlab-proof'] as const;
export const FORWARD_TIMEOUT_MS = 60_000;

// What waits on the viewer in Docket and their newest notices, one per thing, as Docket made them
export type DocketNeeds = Output<typeof docket.needs>;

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

export class Docket implements Kept {
  readonly base: string;
  private readonly fetcher: typeof fetch;
  // each viewer's needs, kept while Docket's changes feed is open and has said nothing changed since
  private readonly kept = new Map<string, Promise<DocketNeeds | null>>();
  private live = false;

  constructor(base: string, fetcher: typeof fetch = fetch) {
    this.base = base;
    this.fetcher = fetcher;
  }

  private api(identity: Record<string, string>): Client<typeof docket> {
    return client(docket, { base: this.base, headers: identity, timeoutMs: 10_000, fetch: this.fetcher });
  }

  changed(live: boolean): void {
    this.live = live;
    this.kept.clear();
  }

  // Home's Docket rows for the viewer the identity headers prove; null when Docket doesn't answer (Home goes on).
  needs(identity: Record<string, string>): Promise<DocketNeeds | null> {
    const who = JSON.stringify(identity);
    const kept = this.kept.get(who);
    if (kept) return kept;
    const asked = this.api(identity)
      .needs({})
      .catch(() => null);
    if (!this.live) return asked;
    this.kept.set(who, asked);
    void asked.then((n) => {
      if (n === null && this.kept.get(who) === asked) this.kept.delete(who); // not an answer to keep
    });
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
