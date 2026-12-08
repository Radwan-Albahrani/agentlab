// Epoch seconds (default now) as ISO 8601 in UTC, e.g. 2026-11-04T11:48:15.816Z: how T3 and the stores write times,
// so they compare as strings.
// An ISO 8601 time as epoch ms; 0 when there is none or it doesn't read.
export function fromIso(text: string): number {
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : 0;
}

export const DAY = 86400; // seconds in a day

// Epoch seconds as whole epoch ms, the unit every table keeps.
export const toMs = (seconds: number): number => Math.round(seconds * 1000);

export function stamp(at?: number): string {
  return new Date(at === undefined ? Date.now() : at * 1000).toISOString();
}

// Such a time (T3's, a store's) in epoch seconds; 0 when there is none, a RangeError when it isn't a time.
export function epoch(iso: unknown): number {
  if (typeof iso !== 'string' || !iso) return 0;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new RangeError(`not a T3 time: ${iso}`);
  return ms / 1000;
}
