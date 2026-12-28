import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { initLogger } from 'evlog';
import { clearMemoryLogs, createMemoryDrain, readMemoryLogs } from 'evlog/memory';
import { wide } from '#packages/platform/src/log/wide.ts';

const STORE = 'wide-test';
const look = (found: number) => Effect.succeed(found).pipe(wide('look', {}, (n: number) => n > 0));

beforeAll(() => {
  initLogger({ env: { service: 't' }, silent: true, drain: createMemoryDrain({ store: STORE }) });
});
afterAll(() => {
  initLogger({ env: { service: 't' } });
  clearMemoryLogs(STORE);
});

test('a look that found nothing writes no event; one that found something, or failed, does', async () => {
  Effect.runSync(look(0));
  Effect.runSync(look(2));
  Effect.runSyncExit(Effect.fail(new Error('down')).pipe(wide('look', {}, () => false)));
  while (readMemoryLogs({ store: STORE }).length < 2) await Bun.sleep(1); // evlog hands an event over a moment later
  expect(readMemoryLogs({ store: STORE }).map((e) => e.level)).toEqual(['info', 'error']);
});
