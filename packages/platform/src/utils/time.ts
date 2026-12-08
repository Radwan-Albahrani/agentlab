// Epoch seconds (default now) as ISO 8601 in UTC, e.g. 2026-11-04T11:48:15.816Z: how T3 and the stores write times,
// so they compare as strings.
export function stamp(at?: number): string {
  return new Date(at === undefined ? Date.now() : at * 1000).toISOString();
}
