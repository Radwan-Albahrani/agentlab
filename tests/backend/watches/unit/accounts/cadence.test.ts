import { describe, expect, test } from 'bun:test';
import { checkEveryMs, LATE_EVERY_MS } from '#backend/src/features/watches/accounts/utils/cadence.ts';

describe('when a watch’s checks run', () => {
  test('every 15 minutes for the first 2 hours after release, hourly to a day, then every 6 hours', () => {
    const at = (hours: number) => checkEveryMs(1000, 1000 + hours * 3600);
    expect([at(0), at(1.99), at(2), at(23.99), at(24), at(30)]).toEqual([
      15 * 60_000,
      15 * 60_000,
      60 * 60_000,
      60 * 60_000,
      LATE_EVERY_MS,
      6 * 3600_000,
    ]);
  });
});
