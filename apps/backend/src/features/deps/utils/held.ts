// What the dependency job left for the hub to show: the updates held back, and its last run.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DepsRun, type HeldUpdate } from '@agentlab/core/host';
import { firstError, Holds, type Hold } from '@agentlab/platform/releases';
import { liveHolds, pinsAt } from '@agentlab/platform/releases/held';

function holdsIn(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

// The updates held back on the running release, newest first, each with its first error in a sentence and its log:
// the dependency job's (held.json, tried again at its next run, `retryAt`) while the release has not reached that
// version, and agentctl update's rollbacks (rolled-back.json) while the release's pin still names that version.
export function heldUpdates(dir: string, release: string, retryAt: number | null = null): HeldUpdate[] {
  const out: HeldUpdate[] = [];
  const pins = pinsAt(release);
  const rolled = Holds.safeParse(holdsIn(join(dir, 'rolled-back.json')) ?? {});
  const rolledBackNow: Record<string, Hold> = rolled.success
    ? Object.fromEntries(Object.entries(rolled.data).filter(([name, h]) => pins.get(name) === h.version))
    : {};
  const sources: [Record<string, Hold>, boolean][] = [
    [liveHolds(holdsIn(join(dir, 'held.json')), release), false],
    [rolledBackNow, true],
  ];
  for (const [holds, rolledBack] of sources) {
    for (const [name, h] of Object.entries(holds)) {
      out.push({
        name,
        version: h.version,
        check: h.check,
        at: h.at,
        rolledBack,
        error: firstError(h.check, h.log),
        log: h.log,
        retryAt: rolledBack ? null : retryAt,
      });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

// The dependency job's last run from its status.json, or null before the first (or one written before runs said this).
export function depsRun(dir: string): DepsRun | null {
  try {
    const parsed = DepsRun.safeParse(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
