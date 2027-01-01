import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { ThrottleProcService } from '#backend/src/features/throttle/proc.service.ts';
import { ThrottleRunService } from '#backend/src/features/throttle/run.service.ts';
import { ThrottleSpoolService } from '#backend/src/features/throttle/spool.service.ts';
import { refusedWhy } from '#backend/src/features/throttle/utils/spool.ts';
import { alikeOf, describe, type Options } from '#backend/src/features/throttle/utils/throttle-run.ts';

const procs = ThrottleProcService.make();
const plainDir = ThrottleSpoolService.make().plainDir;
const project = (cwd: string) => Effect.runSync(procs.project(cwd));
const ownRoomMb = (cgroup: string) => Effect.runSync(procs.ownRoomMb(cgroup));
const tree = (root: number, proc: string) => Effect.runSync(procs.tree(root, proc));
const running = <A>(o: Options, use: (run: ThrottleRunService['Service']) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(ThrottleRunService), use).pipe(Effect.provide(ThrottleRunService.layer(o))),
  );
const admit = (o: Options, tool: string, signature: string, label: string, deadline: number) =>
  running(o, (r) => r.admit(tool, signature, label, deadline));
const report = (o: Options, id: string, tool: string, signature: string, peak: number) =>
  running(o, (r) => r.report(id, tool, signature, { peakMb: peak, cores: 1.5, ranMs: 4000 }));
const runMeasured = (o: Options, argv: readonly string[], id: string | undefined) =>
  running(o, (r) => r.runMeasured(argv, id));
const main = (argv: readonly string[], o: Options) => running(o, (r) => r.run(argv));

let dir = '';
let spool = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'throttle-'));
  spool = join(dir, 'spool');
  mkdirSync(spool);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function options(over: Partial<Options> = {}): Options {
  return {
    spool,
    cwd: dir,
    cgroup: join(dir, 'no-cgroup'), // unknown: as good as unlimited
    proc: '/proc',
    now: () => Date.now(),
    sleep: (ms) => Effect.sleep(Math.min(ms, 20)),
    ...over,
  };
}

const alive = (): void => {
  writeFileSync(join(spool, 'broker.alive'), JSON.stringify({ at: Date.now() / SECOND_MS })); // the shims' file: seconds
};

test('a command is learned under its repository and folder, the same from every worktree', () => {
  mkdirSync(join(dir, 'shop', '.git', 'worktrees', 't3-1a2b'), { recursive: true });
  writeFileSync(join(dir, 'shop', '.git', 'worktrees', 't3-1a2b', 'commondir'), '../..\n');
  mkdirSync(join(dir, 'shop', 'web'), { recursive: true });
  mkdirSync(join(dir, 't3-1a2b', 'web'), { recursive: true });
  writeFileSync(join(dir, 't3-1a2b', '.git'), `gitdir: ${join(dir, 'shop', '.git', 'worktrees', 't3-1a2b')}\n`);
  expect(project(join(dir, 'shop', 'web')).learns).toBe('shop/web');
  const worktree = project(join(dir, 't3-1a2b', 'web'));
  expect(describe('bun', ['run', '--watch', 'build', 'extra'], worktree)).toEqual([
    'bun run build @ shop/web',
    'bun run build · t3-1a2b',
  ]);
  expect(project(join(dir, 't3-1a2b')).learns).toBe('shop');
  expect(project('/').learns).toBe('');
});

test('commands that run different things are learned apart', () => {
  const here = { label: 'shop', learns: 'shop', root: '/work/shop' };
  const signature = (tool: string, ...args: string[]) => describe(tool, args, here)[0];
  expect(signature('bunx', 'turbo', 'run', 'lint')).toBe('bunx turbo run lint @ shop');
  expect(signature('bunx', 'turbo', 'run', 'lint', 'build')).toBe('bunx turbo run lint build @ shop');
  expect(signature('turbo', 'run', 'test')).toBe('turbo run test @ shop');
  expect(signature('bun', 'run', 'turbo', 'run', 'build')).toBe('bun run turbo run build @ shop');
  expect(signature('pnpm', 'exec', 'vitest', 'run')).toBe('pnpm exec vitest @ shop');
  expect(signature('bun', '/work/shop/tools/a.ts')).toBe('bun tools/a.ts @ shop');
  expect(signature('bunx', 'vite', '--port', '47912')).toBe('bunx vite @ shop'); // a port is not what runs
  expect(signature('bun', 'test', './src/a.test.tsx')).toBe('bun test <test file> @ shop'); // each file is mostly run once
  expect(signature('bunx', 'vitest', 'run', 'src/a.spec.ts', 'src/b.spec.ts')).toBe(
    'bunx vitest run <test files> @ shop',
  );
  expect(describe('bun', ['test', 'src/a.test.ts'], here)[1]).toBe('bun test src/a.test.ts · shop');
  expect(signature('bun', 'tools/b.ts')).toBe('bun tools/b.ts @ shop');
});

test("this agent's room is its cgroup limit less what it uses, the file cache counting as free", () => {
  const cg = join(dir, 'cg');
  mkdirSync(cg);
  writeFileSync(join(cg, 'memory.max'), `${8 * 1024 ** 3}\n`);
  writeFileSync(join(cg, 'memory.current'), `${6 * 1024 ** 3}\n`);
  writeFileSync(join(cg, 'memory.stat'), `anon 100\nfile ${1024 ** 3}\n`);
  expect(ownRoomMb(cg)).toBe(3072);
  writeFileSync(join(cg, 'memory.max'), 'max\n');
  expect(ownRoomMb(cg)).toBe(1e6);
  expect(ownRoomMb(join(dir, 'missing'))).toBe(1e6);
});

test("a process tree's memory and processor time add up its children at any depth, ended ones too", () => {
  const proc = join(dir, 'proc');
  const fake = (pid: number, parent: number, pages: number, ticks: number): void => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    const rest = ['S', parent, ...Array.from({ length: 19 }, () => 0), pages];
    rest[11] = ticks; // its own
    rest[13] = ticks; // of the children it waited for
    writeFileSync(join(proc, String(pid), 'stat'), `${pid} (sh (x)) ${rest.join(' ')}\n`);
  };
  fake(10, 1, 256 * 2, 50); // 2 MB
  fake(11, 10, 256 * 3, 100);
  fake(12, 11, 256, 0);
  fake(13, 1, 256 * 100, 900); // someone else's
  expect(tree(10, proc)).toEqual({ rssMb: 6, cpuSeconds: 3 });
});

test('a command runs on the job cores, and what it used of them is measured', async () => {
  const cores = join(dir, 'agent-job-cores');
  writeFileSync(cores, '#!/bin/sh\n[ "$1" = --count ] && { echo 4; exit; }\nexport ON_JOB_CORES=1\nexec "$@"\n', {
    mode: 0o755,
  });
  const o = options({ jobCores: cores });
  const [code, { cores: used }] = await runMeasured(
    o,
    ['sh', '-c', 'test "$ON_JOB_CORES" = 1 && timeout 0.5 sh -c "while :; do :; done"; test $? = 124'],
    undefined,
  );
  expect(code).toBe(0);
  expect(used).toBeGreaterThan(0);
  alive();
  await admit(o, 'bun', 's', 'l', Date.now() + 100);
  const posted = readdirSync(spool).find((f) => f.endsWith('.job')) ?? '';
  expect(JSON.parse(readFileSync(join(spool, posted), 'utf8'))).toMatchObject({ job_cores: 4 });
});

test('without a live broker it runs on the local check, writing nothing to the spool', async () => {
  expect(await admit(options(), 'bun', 'sig', 'label', Date.now() + 5 * SECOND_MS)).toBeUndefined();
  expect(readdirSync(spool)).toEqual([]);
});

test('with a live broker it waits for its go, touching its job meanwhile', async () => {
  alive();
  const waiting = admit(options(), 'bun', 'bun test @ shop', 'bun test · shop', Date.now() + 10 * SECOND_MS);
  let job: string | undefined;
  for (let i = 0; i < 100 && !job; i++) {
    job = readdirSync(spool).find((f) => f.endsWith('.job'));
    await Bun.sleep(10);
  }
  expect(job).toMatch(/^[0-9a-f]{12}\.job$/);
  const id = (job ?? '').slice(0, 12);
  expect(JSON.parse(readFileSync(join(spool, `${id}.job`), 'utf8'))).toMatchObject({
    signature: 'bun test @ shop',
    tool: 'bun',
    label: 'bun test · shop',
  });
  writeFileSync(join(spool, `${id}.go`), JSON.stringify({ estimate_mb: 900 }));
  expect(await waiting).toBe(id);
});

test('a job looks for its answer often at first, then as often as the broker ticks', async () => {
  let t = Date.now();
  const start = t;
  const looks: { at: number; ms: number }[] = [];
  const sleep = (ms: number) =>
    Effect.sync(() => {
      looks.push({ at: t - start, ms });
      t += ms;
    });
  alive();
  await admit(options({ now: () => t, sleep }), 'bun', 's', 'l', start + 4 * SECOND_MS);
  expect(new Set(looks.filter((l) => l.at < 2 * SECOND_MS).map((l) => l.ms))).toEqual(new Set([25]));
  expect(new Set(looks.filter((l) => l.at >= 2 * SECOND_MS).map((l) => l.ms))).toEqual(new Set([500]));
});

test('a broker that goes quiet leaves the decision to the local check; the deadline ends any wait', async () => {
  alive();
  let t = Date.now();
  const o = options({ now: () => t });
  const waiting = admit(o, 'bun', 's', 'l', t + 60 * SECOND_MS);
  await Bun.sleep(30);
  t += 30 * SECOND_MS; // broker.alive is stale now
  expect(await waiting).toMatch(/^[0-9a-f]{12}$/);
});

test("a job the broker refuses stops waiting, says the broker's reason and leaves nothing behind", async () => {
  alive();
  const waiting = admit(options(), 'bun', 'bun run build @ shop', 'bun run build · shop', Date.now() + 10 * SECOND_MS);
  let job: string | undefined;
  for (let i = 0; i < 100 && !job; i++) {
    job = readdirSync(spool).find((f) => f.endsWith('.job'));
    await Bun.sleep(10);
  }
  const id = (job ?? '').slice(0, 12);
  writeFileSync(join(spool, `${id}.refused`), JSON.stringify({ reason: 'This build refused: the disk is full.' }));
  expect(await waiting).toBe(id);
  expect(refusedWhy(plainDir(spool), id)).toBe('This build refused: the disk is full.');
  expect(readdirSync(spool).filter((f) => f.startsWith(id))).toEqual([]);
  expect(refusedWhy(plainDir(spool), 'abc123abc123')).toBeUndefined();
});

test('the report says the peak (none for docker) and clears the job', async () => {
  for (const f of ['abc123abc123.job', 'abc123abc123.go', 'abc123abc123.run']) writeFileSync(join(spool, f), '{}');
  await report(options(), 'abc123abc123', 'bun', 'bun test @ shop', 812);
  expect(readdirSync(spool)).toEqual(['abc123abc123.done']);
  expect(JSON.parse(readFileSync(join(spool, 'abc123abc123.done'), 'utf8'))).toEqual({
    signature: 'bun test @ shop',
    peak_mb: 812,
    cores: 1.5,
    ran_ms: 4000,
  });
  await report(options(), 'def456def456', 'docker', 'docker build @ shop', 812);
  expect(JSON.parse(readFileSync(join(spool, 'def456def456.done'), 'utf8'))).toEqual({
    signature: 'docker build @ shop',
    peak_mb: null,
    cores: null,
    ran_ms: null,
  });
});

test('the command runs at nice 19 and its exit code or signal is what the run ends with', async () => {
  expect((await runMeasured(options(), ['sh', '-c', 'exit 3'], undefined))[0]).toBe(3);
  expect((await runMeasured(options(), ['sh', '-c', 'kill -TERM $$'], undefined))[0]).toBe('SIGTERM');
  const [code] = await runMeasured(options(), ['sh', '-c', 'test "$(nice)" -ge 19'], 'aaaaaaaaaaaa');
  expect(code).toBe(0);
  expect(JSON.parse(readFileSync(join(spool, 'aaaaaaaaaaaa.run'), 'utf8'))).toHaveProperty('rss_mb');
});

test("a review's command says so to the broker and keeps the niceness of its shell", async () => {
  const own = Bun.spawnSync(['nice']).stdout.toString().trim();
  const [code] = await runMeasured(options({ review: true }), ['sh', '-c', `test "$(nice)" -eq ${own}`], undefined);
  expect(code).toBe(0);
  alive();
  const waiting = admit(options({ review: true }), 'bun', 'sig', 'label', Date.now() + 10 * SECOND_MS);
  let job: string | undefined;
  while (!job) {
    await Bun.sleep(5);
    job = readdirSync(spool).find((f) => f.endsWith('.job'));
  }
  expect(JSON.parse(readFileSync(join(spool, job), 'utf8'))).toMatchObject({ review: true });
  writeFileSync(join(spool, job.replace('.job', '.go')), '{"estimate_mb":1}');
  await waiting;
});

test('a whole run with a broker: job, go, the leader mark while it runs, then the done report', async () => {
  alive();
  const broker = setInterval(() => {
    for (const f of readdirSync(spool).filter((f) => f.endsWith('.job'))) {
      const go = join(spool, f.replace('.job', '.go'));
      if (!existsSync(go)) writeFileSync(go, JSON.stringify({ estimate_mb: 100 }));
    }
  }, 10);
  try {
    const marker = join(dir, 'saw-leader');
    const script = `ls ${spool} | grep -q '^pid-' && touch ${marker}; exit 0`;
    expect(await main(['make', 'sh', '-c', script], options())).toBe(0);
    expect(existsSync(marker)).toBe(true);
    const files = readdirSync(spool);
    expect(files.filter((f) => f.endsWith('.done'))).toHaveLength(1);
    expect(files.filter((f) => /\.(job|go|run)$/.test(f) || f.startsWith('pid-'))).toEqual([]);
  } finally {
    clearInterval(broker);
  }
});

test('what a command works on is left out, never the program it runs', () => {
  expect(alikeOf('npx eslint src/a.ts @ shop')).toBe('npx eslint <file> @ shop');
  for (const own of [
    'bun scripts/build.ts @ shop',
    'bun run build.ts @ shop',
    'npx tsx seed.ts @ shop',
    'npx eslint src @ shop',
  ])
    expect(alikeOf(own)).toBeUndefined();
});
