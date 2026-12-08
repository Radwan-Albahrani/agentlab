import { expect, test } from 'bun:test';
import { byWeight, finishedIn, lintWeights } from '../../../../scripts/ci/deal.ts';

const times = {
  version: 1 as const,
  ms: { 'apps/hub': 2300, 'apps/accounts': 2200, scripts: 700, 'packages/log': 900 },
};

test('every path lands in exactly one shard, the heavy ones apart, a path not measured weighed as the median', () => {
  const paths = ['apps/hub/', 'apps/accounts/', 'scripts/', 'packages/log/', 'packages/new/'];
  const shards = byWeight(paths, lintWeights(times), 3);
  expect(shards.flat().toSorted()).toEqual(paths.toSorted());
  expect(shards.find((s) => s.includes('apps/hub/'))).not.toContain('apps/accounts/');
  // the new path weighs the median (1.5 s), as much as accounts: a shard of its own too
  for (const heavy of ['apps/hub/', 'apps/accounts/'])
    expect(shards.find((s) => s.includes('packages/new/'))).not.toContain(heavy);
});

test("a lint weight is a path's time less the fastest's, the start every run pays once", () => {
  const weight = lintWeights(times);
  expect([weight('apps/hub/'), weight('apps/hub'), weight('scripts/'), weight('apps/none/')]).toEqual([
    1600,
    1600,
    1,
    undefined,
  ]);
});

test("oxlint's own time, in seconds or milliseconds", () => {
  expect(finishedIn('Found 0 warnings and 0 errors.\nFinished in 3.3s on 102 files with 380 rules')).toBe(3300);
  expect(finishedIn('Finished in 894ms on 4 files')).toBe(894);
  expect(finishedIn('no time')).toBeUndefined();
});
