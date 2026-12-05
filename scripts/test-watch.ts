// The test guard's watch, on a thread of its own so a test that holds the event loop can't hide from it: once the
// process's memory passes the limit, it says so and kills the run, before it can take the machine down with it.
import { writeSync } from 'node:fs';
import { workerData } from 'node:worker_threads';

const { limitMb } = workerData as { limitMb: number };
setInterval(() => {
  const rss = Math.round(process.memoryUsage.rss() / 2 ** 20);
  if (rss <= limitMb) return;
  writeSync(
    2,
    `\ntest guard: this bun test is at ${rss} MB, over its ${limitMb} MB limit (AGENTLAB_TEST_RSS_MB); killed it.\n` +
      'The test that grew it is the one running now: the last file and test named above.\n',
  );
  process.kill(process.pid, 'SIGKILL');
}, 100);
