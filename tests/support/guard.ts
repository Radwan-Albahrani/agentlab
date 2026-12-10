// Preloaded into every bun test run from the repo root (bunfig.toml): a run fails loudly, never the machine, and every
// test file starts from the same state whichever files ran before it in the same process (CI runs them in workers
// that keep one global across their files, in random order). A watch thread kills the run once its memory passes
// AGENTLAB_TEST_RSS_MB (default 1536; 0 is off). After each file: the environment is put back, spies and the clock are
// restored, agentctl's output (OUT) is emptied, and a queue or worker left open fails that file, naming where it was made. The rules are in AGENTS.md.
import { plugin } from 'bun';
import { afterAll, mock, setSystemTime } from 'bun:test';
import { Worker } from 'node:worker_threads';
import { openQueues } from '@agentlab/platform/queue';
import { OUT } from '#agentctl/src/core/util.ts';

const limitMb = Number(process.env['AGENTLAB_TEST_RSS_MB'] ?? 1536);
if (limitMb > 0) {
  new Worker(new URL('../../scripts/test-watch.ts', import.meta.url), { workerData: { limitMb } }).unref();
}

// a Valkey of its own per worker: AGENTLAB_TEST_QUEUE=/queue/{worker}.sock (CI starts one per worker)
const queue = process.env['AGENTLAB_TEST_QUEUE'];
if (queue?.includes('{worker}'))
  process.env['AGENTLAB_TEST_QUEUE'] = queue.replace('{worker}', process.env['BUN_TEST_WORKER_ID'] ?? '1');

const env = { ...process.env };
const cwd = process.cwd();

const where = (at: string) =>
  at
    .split('\n')
    .find((l) => /\.test\.ts|tests\/|testing\.ts/.test(l))
    ?.trim() ?? '';

function fileDone(file: string): void {
  for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
  Object.assign(process.env, env);
  if (process.cwd() !== cwd) process.chdir(cwd);
  mock.restore();
  setSystemTime();
  OUT.reset();
  const open = openQueues();
  if (!open.length) return;
  throw new Error(
    `test guard: ${file} left ${open.length} queue(s) or worker(s) open, still running after its tests:\n` +
      open.map((o) => `  ${o.kind} ${o.name} ${where(o.at)}`).join('\n'),
  );
}
(globalThis as Record<string, unknown>)['__agentlabTestFileDone'] = fileDone;

// Each test file gets an afterAll of its own, the last it registers: a preload's own afterAll runs once per process.
plugin({
  name: 'agentlab-test-file-reset',
  setup(build) {
    build.onLoad({ filter: /\.test\.ts$/ }, async ({ path }) => ({
      loader: 'ts',
      contents:
        (await Bun.file(path).text()) +
        "\nimport { afterAll as __agentlabAfterAll } from 'bun:test';\n" +
        `__agentlabAfterAll(() => (globalThis as any).__agentlabTestFileDone(${JSON.stringify(path)}));\n`,
    }));
  },
});

// the last file's open queues fail it too when a file is loaded some other way
afterAll(() => {
  const open = openQueues();
  if (open.length) throw new Error(`test guard: ${open.length} queue(s) or worker(s) left open at the end of the run`);
});
