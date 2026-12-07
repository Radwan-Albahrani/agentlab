// Whether the public side ([public]) serves anything yet: `agentctl apply` writes <data>/state/public-ready.json once
// the public tunnel, its DNS and its token are all in place (ok), or why not. Until then an approved route is saved,
// not live. The marker names the hostname pattern it was set up for, so a changed pattern is not live either.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export const PUBLIC_READY = 'public-ready.json'; // under <data>/state/

export interface PublicReady {
  ok: boolean;
  why: string;
  at: number;
  hostname: string;
}

const Ready = z.object({ ok: z.boolean(), why: z.string(), at: z.number(), hostname: z.string() });

// The marker in `stateDir`, or null when there is none (or it can't be read).
export function readPublicReady(stateDir: string): PublicReady | null {
  try {
    const parsed = Ready.safeParse(JSON.parse(readFileSync(join(stateDir, PUBLIC_READY), 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// Whether routes on the `hostname` pattern are served now, else why not.
export function publicReadyFor(
  ready: PublicReady | null,
  hostname: string,
): { live: true } | { live: false; why: string } {
  if (!ready) return { live: false, why: 'the public tunnel is not set up yet (agentctl apply)' };
  if (!ready.ok) return { live: false, why: ready.why || 'the public tunnel is not set up' };
  if (ready.hostname !== hostname)
    return { live: false, why: `the public tunnel was set up for ${ready.hostname}, not ${hostname} (agentctl apply)` };
  return { live: true };
}
