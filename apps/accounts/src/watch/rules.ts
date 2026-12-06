// A reading judged against the usual, with no model. The baseline is taken by code at release, hour by hour: for each
// hour of the watch's window, the same hour of day yesterday and a week earlier (a release at peak traffic is compared
// with peak traffic), kept per group as per-hour counts or sums (a value reading, like a p95, keeps the reading). Each
// tick's window is compared with its hour's usual, scaled to the window. Until the baseline is there, or when it could
// not be read, only absolute rules fire.
import type { Rule } from './spec.ts';

export interface Baseline {
  usual: Record<string, number[]>; // per group, per hour after release: per hour (count, sum) or the reading (value)
  windows: number; // how many days it was read from (0: it could not be read, only absolute rules apply)
}

export interface Judged {
  group: string;
  value: number;
  usual: number; // for this window
  fired: boolean;
  severe: boolean; // told to the owner before triage
  isNew: boolean; // the group was never seen before release
}

export const SEVERE_FACTOR = 10;
export const SEVERE_NEW = 20; // events of something new that count as severe at once
export const NO_BASELINE: Baseline = { usual: {}, windows: 0 };

// The baseline from its readings: per day read, per hour after release, each group's number.
export function baselineOf(days: Record<string, number>[][]): Baseline {
  const usual: Record<string, number[]> = {};
  const hours = Math.max(0, ...days.map((d) => d.length));
  const groups = new Set(days.flatMap((d) => d.flatMap((h) => Object.keys(h))));
  for (const g of groups) {
    usual[g] = Array.from({ length: hours }, (_, k) => {
      const each = days.map((d) => d[k]?.[g] ?? 0);
      return each.reduce((a, b) => a + b, 0) / Math.max(1, days.length);
    });
  }
  return { usual, windows: days.length };
}

// The group's usual for the hour after release that `hour` is in (the last hour read past the end of it).
export function usualAt(baseline: Baseline, group: string, hour: number): number {
  const each = baseline.usual[group];
  if (!each?.length) return 0;
  return each[Math.min(Math.max(0, hour), each.length - 1)] ?? 0;
}

// All groups together, over the whole window read: per hour (count, sum), or the mean reading (value).
export function usualOverall(baseline: Baseline, op: 'count' | 'sum' | 'value'): number | null {
  if (!baseline.windows) return null;
  const hours = Object.values(baseline.usual);
  const length = Math.max(0, ...hours.map((h) => h.length));
  if (!length) return 0;
  const perHour = Array.from({ length }, (_, k) => {
    const each = hours.map((h) => h[k] ?? 0);
    return op === 'value' ? Math.max(0, ...each) : each.reduce((a, b) => a + b, 0);
  });
  return perHour.reduce((a, b) => a + b, 0) / length;
}

// Each group of a tick's reading, judged; `hour` is the hour after release the window is in.
export function judge(
  rule: Rule,
  op: 'count' | 'sum' | 'value',
  groups: Record<string, number>,
  minutes: number,
  baseline: Baseline | null,
  hour = 0,
): Judged[] {
  const scale = op === 'value' ? 1 : minutes / 60;
  const known = baseline !== null && baseline.windows > 0;
  return Object.entries(groups).map(([group, value]) => {
    const usual = known ? usualAt(baseline, group, hour) * scale : 0;
    const isNew = known && !(group in baseline.usual);
    let fired: boolean;
    switch (rule.type) {
      case 'any':
        fired = known && value > 0 && usual === 0;
        break;
      case 'ratio':
        fired = known && value >= rule.min && (usual === 0 || value >= rule.factor * usual);
        break;
      case 'absolute':
        fired = value > rule.above;
        break;
    }
    const severe = fired && (usual > 0 ? value >= SEVERE_FACTOR * usual : value >= SEVERE_NEW);
    return { group, value, usual, fired, severe, isNew };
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
