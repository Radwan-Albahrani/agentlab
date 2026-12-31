// The throttle's two services: the broker serves until it is stopped, and the agent's end runs a command on the local
// check when no broker is alive.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Fiber, Layer } from 'effect';
import { HostContext } from '#backend/src/core/host-context.ts';
import {
  ThrottleBrokerService,
  ThrottleFactsService,
  ThrottlePeaksService,
  ThrottleRunService,
  ThrottleService,
  ThrottleSpoolService,
} from '#backend/src/features/throttle/index.ts';
import { fakeHost } from '#tests/backend/support/host/helpers.ts';

const data = mkdtempSync(join(tmpdir(), 'throttle-service-'));
afterAll(() => {
  rmSync(data, { recursive: true, force: true });
});

test('the broker serves until it is interrupted', async () => {
  const { host } = fakeHost({ data });
  const serving = Effect.flatMap(Effect.service(ThrottleService), (t) => t.serve).pipe(
    Effect.provide(ThrottleService.layer.pipe(Layer.provide(Layer.succeed(HostContext, host)))),
  );
  const fiber = Effect.runFork(serving);
  await Bun.sleep(100);
  await Effect.runPromise(Fiber.interrupt(fiber));
});

test('the broker admits a build run the watcher asks for, from a folder of the host’s own', async () => {
  const { host } = fakeHost({ data });
  const builds = join(host.paths.throttle, 'builds');
  mkdirSync(builds, { recursive: true });
  writeFileSync(
    join(builds, 'aaaaaaaaaaaa.job'),
    JSON.stringify({ signature: 'build run', tool: 'build', label: 'b', created: 1, estimate_mb: 8192 }),
  );
  const facts = Layer.succeed(ThrottleFactsService, {
    pool: Effect.succeed<[number, number]>([1000, 64_000]),
    agent: () => Effect.succeed(undefined),
    scopes: () => Effect.succeed(new Map<string, string>()),
    agentCores: () => Effect.succeed(undefined),
    memoryPressure: Effect.succeed(0),
    ioPressure: Effect.succeed(0),
    cpuPressure: Effect.succeed(0),
    refused: () => Effect.succeed(new Map<string, string>()),
  });
  await Effect.runPromise(
    Effect.flatMap(Effect.service(ThrottleBrokerService), (b) => b.tick).pipe(
      Effect.provide(
        ThrottleBrokerService.layer.pipe(
          Layer.provide(Layer.mergeAll(ThrottlePeaksService.layer, facts, ThrottleSpoolService.layer)),
          Layer.provide(Layer.succeed(HostContext, host)),
        ),
      ),
    ),
  );
  expect(JSON.parse(readFileSync(join(builds, 'aaaaaaaaaaaa.go'), 'utf8'))).toEqual({ estimate_mb: 8192 });
});

test('the agent runs the command and ends as it ended, with no broker to ask', async () => {
  const spool = join(data, 'spool');
  mkdirSync(spool, { recursive: true });
  const options = {
    spool,
    cwd: data,
    cgroup: join(data, 'no-cgroup'), // unknown: as good as unlimited
    proc: '/proc',
    now: () => Date.now(),
    sleep: (ms: number) => Effect.sleep(Math.min(ms, 20)),
  };
  const run = (argv: string[]) =>
    Effect.runPromise(
      Effect.flatMap(Effect.service(ThrottleRunService), (t) => t.run(argv)).pipe(
        Effect.provide(ThrottleRunService.layer(options)),
      ),
    );
  expect(await run(['sh', 'sh', '-c', 'exit 0'])).toBe(0);
  expect(await run(['sh', 'sh', '-c', 'exit 3'])).toBe(3);
});
