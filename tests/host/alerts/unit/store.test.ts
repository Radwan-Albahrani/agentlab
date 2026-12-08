import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '#host/src/store.ts';

const dir = mkdtempSync(join(tmpdir(), 'store-test-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('an event written by another process during a trim is kept', async () => {
  const store = new Store(dir);
  const total = 6000;
  const writer = Bun.spawn([
    'bun',
    join(import.meta.dir, '..', '..', 'support', 'fixtures', 'append-events.ts'),
    dir,
    String(total),
  ]);
  let trims = 0;
  while (writer.exitCode === null) {
    store.trimEvents();
    trims++;
    await Bun.sleep(0);
  }
  store.trimEvents();
  expect(trims).toBeGreaterThan(1);
  const seqs = readFileSync(join(dir, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { at: number }).at);
  expect(seqs.at(-1)).toBe(total - 1);
  // a trim only takes from the front: what is left has no gap
  const first = seqs[0] ?? 0;
  expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => first + i));
}, 60_000);
