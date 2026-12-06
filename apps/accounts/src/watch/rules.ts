// A reading judged against the usual, with no model. The baseline is taken by code at release: the 24 h before it and,
// when the monitor's window can be placed in the past, the same 24 h a week earlier, kept per group as a per-hour mean
// (a value reading, like a p95, keeps the mean of its readings). Each tick's window is compared with that usual scaled
// to the window.
import type { Rule } from './spec.ts';

export interface Baseline {
  usual: Record<string, number>; // per group: per hour (count, sum) or the reading itself (value)
  windows: number; // how many 24 h readings it was made from
}

export interface Judged {
  group: string;
  value: number;
  usual: number; // for this window
  fired: boolean;
  severe: boolean; // told to the owner before triage
}

export const SEVERE_FACTOR = 10;
export const SEVERE_NEW = 20; // events of something new that count as severe at once

// The baseline of a monitor from its 24 h readings (one or two).
export function baselineOf(days: Record<string, number>[], op: 'count' | 'sum' | 'value'): Baseline {
  const usual: Record<string, number> = {};
  const groups = new Set(days.flatMap((d) => Object.keys(d)));
  for (const g of groups) {
    const each = days.map((d) => d[g] ?? 0);
    const mean = each.reduce((a, b) => a + b, 0) / Math.max(1, days.length);
    usual[g] = op === 'value' ? mean : mean / 24;
  }
  return { usual, windows: days.length };
}

// Each group of a tick's reading, judged.
export function judge(
  rule: Rule,
  op: 'count' | 'sum' | 'value',
  groups: Record<string, number>,
  minutes: number,
  baseline: Baseline | null,
): Judged[] {
  const scale = op === 'value' ? 1 : minutes / 60;
  return Object.entries(groups).map(([group, value]) => {
    const usual = (baseline?.usual[group] ?? 0) * scale;
    let fired: boolean;
    switch (rule.type) {
      case 'any':
        fired = value > 0 && usual === 0;
        break;
      case 'ratio':
        fired = value >= rule.min && (usual === 0 || value >= rule.factor * usual);
        break;
      case 'absolute':
        fired = value > rule.above;
        break;
    }
    const severe = fired && (usual > 0 ? value >= SEVERE_FACTOR * usual : value >= SEVERE_NEW);
    return { group, value, usual, fired, severe };
  });
}

// The window of the next tick: since the last one (or the release), an hour at most.
export function tickWindow(last: number, now: number): { from: number; to: number } {
  return { from: Math.max(last, now - 3600), to: now };
}

// Ticks every 5 minutes in the first hour after release, then every 15.
export function tickEveryMs(releasedAt: number, now: number): number {
  return now - releasedAt < 3600 ? 5 * 60_000 : 15 * 60_000;
}
