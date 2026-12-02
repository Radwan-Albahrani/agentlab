import { afterAll, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { freePort, put, runCommand, startPair, startService, workdir } from './process.ts';

const w = workdir('parity-proc-');
afterAll(w.remove);

// The message a promise failed with ('' when it did not fail).
function failure(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => '',
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );
}

// A tiny service: answers its env on PORT, or exits at once when told to.
const server = put(
  join(w.dir, 'server.ts'),
  [
    "if (process.env['FAIL']) { console.error('broken config'); process.exit(3); }",
    "console.log('starting');",
    "Bun.serve({ port: Number(process.env['PORT']), hostname: '127.0.0.1', fetch: () => Response.json({ home: process.env['HOME'], tz: process.env['TZ'], leak: process.env['AGENTLAB_PARITY_LEAK'] ?? null }) });",
    "console.log('listening');",
  ].join('\n'),
);

test('a service is ready once it answers, runs with only the env it is given, and stops', async () => {
  process.env['AGENTLAB_PARITY_LEAK'] = 'x';
  const port = await freePort();
  const s = await startService({
    name: 'demo',
    cmd: [process.execPath, server],
    env: { PORT: String(port), HOME: w.dir },
    ready: { url: `http://127.0.0.1:${port}/` },
  });
  delete process.env['AGENTLAB_PARITY_LEAK'];
  try {
    const body: unknown = await (await fetch(`http://127.0.0.1:${port}/`)).json();
    expect(body).toEqual({ home: w.dir, tz: 'UTC', leak: null });
    expect(s.logs()).toContain('listening');
  } finally {
    await s.stop();
  }
  expect(await s.exited).not.toBe(0);
  await s.stop(); // twice is fine
});

test('a service can be ready by a log line', async () => {
  const s = await startService({
    name: 'demo',
    cmd: [process.execPath, server],
    env: { PORT: String(await freePort()) },
    ready: { log: /listening/ },
  });
  await s.stop();
});

test('a service that exits before it is ready fails with its output', async () => {
  const start = startService({
    name: 'broken',
    cmd: [process.execPath, server],
    env: { FAIL: '1' },
    ready: { url: 'http://127.0.0.1:9/' },
  });
  expect(await failure(start)).toMatch(/broken exited with 3 before it was ready:\nbroken config/);
});

test('a service that never answers is stopped after its timeout', async () => {
  const start = startService({
    name: 'silent',
    cmd: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    ready: { url: 'http://127.0.0.1:9/' },
    timeoutMs: 300,
  });
  expect(await failure(start)).toContain('silent was not ready in time');
});

test('a pair stops the side that started when the other fails', async () => {
  const port = await freePort();
  const pair = startPair(
    { name: 'python demo', cmd: [process.execPath, server], env: { FAIL: '1' }, ready: { url: 'http://127.0.0.1:9/' } },
    {
      name: 'ts demo',
      cmd: [process.execPath, server],
      env: { PORT: String(port) },
      ready: { url: `http://127.0.0.1:${port}/` },
    },
  );
  expect(await failure(pair)).toContain('python demo exited with 3');
  const after = await fetch(`http://127.0.0.1:${port}/`).then(
    () => 'answers',
    () => 'stopped',
  );
  expect(after).toBe('stopped');
});

test('a command gives its exit, both outputs and its JSON', async () => {
  const r = await runCommand({
    cmd: [
      process.execPath,
      '-e',
      "console.log(JSON.stringify({ ok: true, input: require('fs').readFileSync(0, 'utf8') })); console.error('note'); process.exit(4)",
    ],
    stdin: 'secret\n',
  });
  expect(r).toEqual({
    exit: 4,
    stdout: '{"ok":true,"input":"secret\\n"}\n',
    stderr: 'note\n',
    json: { ok: true, input: 'secret\n' },
  });
  expect((await runCommand({ cmd: [process.execPath, '-e', "console.log('plain')"] })).json).toBeUndefined();
});

test('a command still running at its timeout fails the case with what it printed', async () => {
  const slow = runCommand({
    cmd: [process.execPath, '-e', "console.log('half'); await Bun.sleep(5000)"],
    timeoutMs: 300,
  });
  expect(await failure(slow)).toMatch(/still running after 300 ms:\nhalf/);
});

test('each process gets a fresh HOME of its own, removed when it is done, unless the case gives one', async () => {
  const where = [process.execPath, '-e', "console.log(JSON.stringify(process.env['HOME']))"];
  const [a, b] = await Promise.all([runCommand({ cmd: where }), runCommand({ cmd: where })]);
  expect(a.json).not.toEqual(b.json);
  expect(existsSync(String(a.json))).toBe(false);
  expect((await runCommand({ cmd: where, env: { HOME: w.dir } })).json).toBe(w.dir);
  expect(existsSync(w.dir)).toBe(true);
});
