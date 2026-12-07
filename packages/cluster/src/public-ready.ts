// Whether [public] is live: `agentctl apply` writes this marker (under <data>/state/, next to the routes state) after it
// set up the tunnel, the DNS and the token file, or with the reason it couldn't. The host's intake reads it to tell an
// agent "saved, not live yet: <why>" instead of handing out a URL that doesn't resolve.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PUBLIC_READY = 'public-ready.json'; // under <data>/state/, next to the routes state

export interface PublicReady {
  ok: boolean;
  why: string; // human readable; '' when ok
  at: number; // epoch ms apply wrote it
  hostname: string; // the [public] hostname pattern it was written for
}

// The marker in `stateDir` (<data>/state); null when missing or unreadable.
export function readPublicReady(stateDir: string): PublicReady | null {
  try {
    const v: unknown = JSON.parse(readFileSync(join(stateDir, PUBLIC_READY), 'utf8'));
    if (typeof v !== 'object' || v === null) return null;
    const r = v as Record<string, unknown>;
    if (typeof r['ok'] !== 'boolean' || typeof r['why'] !== 'string') return null;
    if (typeof r['at'] !== 'number' || typeof r['hostname'] !== 'string') return null;
    return { ok: r['ok'], why: r['why'], at: r['at'], hostname: r['hostname'] };
  } catch {
    return null;
  }
}

// Live only when apply finished it for this very hostname pattern (a changed pattern waits for the next apply).
export function publicReadyFor(
  ready: PublicReady | null,
  hostname: string,
): { live: true } | { live: false; why: string } {
  if (!ready) return { live: false, why: 'agentctl apply has not set up public URLs yet: ask the admin to run it' };
  if (ready.hostname !== hostname) {
    return { live: false, why: 'the [public] hostname changed since the last agentctl apply: it must run again' };
  }
  if (!ready.ok) return { live: false, why: ready.why || 'agentctl apply could not set up public URLs' };
  return { live: true };
}
