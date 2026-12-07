// When a watch's checks run (owner decision 15): every 15 minutes for the first 2 hours after release, while a new
// problem shows fastest; then hourly to 24 hours; past that (a window extended beyond a day) every 6 hours.
export const CADENCE = [
  { untilS: 2 * 3600, everyMs: 15 * 60_000 },
  { untilS: 24 * 3600, everyMs: 60 * 60_000 },
] as const;
export const LATE_EVERY_MS = 6 * 3600_000;

export function checkEveryMs(releasedAt: number, now: number): number {
  const since = now - releasedAt;
  return CADENCE.find((c) => since < c.untilS)?.everyMs ?? LATE_EVERY_MS;
}
