// Each service's expected differences sit next to its cases, and every list is well formed.
import { expect, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expectedDiffs, type ExpectedDiff } from './expected.ts';

const APP = join(import.meta.dir, '..');

function keys(dir: string, suffix: string): string[] {
  const path = join(APP, dir);
  if (!existsSync(path)) return [];
  return readdirSync(path)
    .filter((f) => f.endsWith(suffix))
    .map((f) => f.slice(0, -suffix.length))
    .sort();
}

test('every expected-diffs/<key>.ts belongs to a cases/<key>.test.ts and exports its checked list as default', async () => {
  const cases = new Set(keys('cases', '.test.ts'));
  for (const key of keys('expected-diffs', '.ts')) {
    expect(cases.has(key) ? key : `expected-diffs/${key}.ts has no cases/${key}.test.ts`).toBe(key);
    const mod = (await import(join(APP, 'expected-diffs', `${key}.ts`))) as { default?: readonly ExpectedDiff[] };
    expect(Array.isArray(mod.default)).toBe(true);
    expectedDiffs(mod.default ?? []);
  }
});
