// Preloaded into every bun test run from the repo root (bunfig.toml): a run fails loudly, never the machine. A watch
// thread kills it once its memory passes AGENTLAB_TEST_RSS_MB (default 1536; 0 is off), and a run that leaves a queue
// or worker open fails, naming where each was made: in one process, what a test leaves running goes on through every
// file after it.
import { Worker } from 'node:worker_threads';
import { afterAll } from 'bun:test';
import { openQueues } from '@agentlab/queue';

const limitMb = Number(process.env['AGENTLAB_TEST_RSS_MB'] ?? 1536);
if (limitMb > 0) {
  new Worker(new URL('./test-watch.ts', import.meta.url), { workerData: { limitMb } }).unref();
}

afterAll(() => {
  const open = openQueues();
  if (!open.length) return;
  const where = (at: string) =>
    at
      .split('\n')
      .find((l) => /\.test\.ts|test\/|testing\.ts/.test(l))
      ?.trim() ?? '';
  throw new Error(
    `test guard: ${open.length} queue(s) or worker(s) left open, still running after their tests:\n` +
      open.map((o) => `  ${o.kind} ${o.name} ${where(o.at)}`).join('\n'),
  );
});
