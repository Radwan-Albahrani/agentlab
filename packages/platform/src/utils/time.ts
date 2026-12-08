// Epoch seconds (default now) as ISO 8601 in UTC, e.g. 2026-11-04T11:48:15.816Z: how T3 and the stores write times,
// so they compare as strings.
// An ISO 8601 time as epoch ms; 0 when there is none or it doesn't read.
export function fromIso(text: string): number {
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : 0;
}

// Epoch seconds as whole epoch ms, the unit every table keeps.
export const toMs = (seconds: number): number => Math.round(seconds * 1000);

export function stamp(at?: number): string {
  return new Date(at === undefined ? Date.now() : at * 1000).toISOString();
}
