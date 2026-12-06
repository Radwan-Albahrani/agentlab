// The code index job on real git repositories, with repowise played by a fake runner.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Queue } from 'bullmq';
import { connection, handle, obliterateAll, queueOf, workerOf } from '@agentlab/queue';
import * as codeindex from './codeindex.ts';
import * as job from './codeindex-job.ts';
import type { Ctx } from './ctx.ts';
import { writeProjects, type FixtureProject } from './db/t3-fixture.ts';
import { CODE_INDEX, codeIndex } from './queue.ts';
import { realShell } from './shell.ts';
import { testCtx, until } from './testing.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
afterEach(() => {
  codeindex.forgetVersions();
});

function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'code-index-')));
  dirs.push(d);
  return d;
}

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

// A repository with one commit, and a context whose commands really run (git) at a fixed clock.
function setup(): { ctx: Ctx & { clock: number }; repo: string } {
  const repo = join(tmp(), 'shop');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'app.ts'), 'export const a = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  const base = testCtx();
  const ctx = { ...base, sh: realShell, clock: 1_800_000_000 };
  ctx.now = () => ctx.clock;
  return { ctx, repo };
}

// repowise as the job sees it: it writes its index, and whatever else `extra` says.
function fake(ran: string[][], extra: (repo: string) => void = () => undefined): job.Runner {
  return (argv, repo, progress) => {
    ran.push(argv);
    mkdirSync(join(repo, '.repowise'), { recursive: true });
    writeFileSync(join(repo, '.repowise', 'wiki.db'), 'db');
    writeFileSync(join(repo, '.repowise', 'wiki.db-wal'), 'wal');
    writeFileSync(join(repo, '.repowise', 'mcp_calls.jsonl'), '{}\n');
    extra(repo);
    progress(50);
    return Promise.resolve({ code: 0, out: '', written: [] });
  };
}

const never = new AbortController().signal;
const status = (repo: string) => git(repo, 'status', '--porcelain', '--untracked-files=all');

describe('indexing a repository', () => {
  test('the first run builds the index without any repowise file reaching git status, nor a worktree', async () => {
    const { ctx, repo } = setup();
    const ran: string[][] = [];
    const progress: number[] = [];
    const tracked = { updateProgress: (p: unknown) => Promise.resolve(void progress.push(Number(p))) };
    expect(await job.runIndex(ctx, { repo, why: 'first' }, tracked, never, fake(ran))).toBe('indexed');
    expect(ran[0]?.slice(0, 8)).toEqual([
      'init',
      '--yes',
      '--no-prose',
      '--no-editor-setup',
      '--no-hook',
      '--no-claude-md',
      '--no-agents',
      '--no-codex',
    ]);
    expect(progress).toEqual([50]);
    expect(status(repo)).toBe('');
    expect(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n')).toContain('/.repowise/');
    expect(existsSync(join(repo, '.gitignore'))).toBe(false); // never the repository's own ignore file
    // a worktree shares the main checkout's exclude: an index there is hidden too
    const tree = join(tmp(), 'shop-tree');
    git(repo, 'worktree', 'add', '-q', tree, '-b', 'side');
    mkdirSync(join(tree, '.repowise'));
    writeFileSync(join(tree, '.repowise', 'cache.db-shm'), 'x');
    expect(status(tree)).toBe('');
    expect(job.indexed(ctx)[repo]?.ok).toBe(true);
  });

  test('a run that leaves a file of repowise’s in the repository fails, and is not retried at the same state', async () => {
    const { ctx, repo } = setup();
    const leak = fake([], (r) => {
      writeFileSync(join(r, 'AGENTS.md'), 'repowise block');
      writeFileSync(join(r, '.mcp.json'), '{}');
    });
    // the job itself never fails: the repository keeps why
    const failed = (runner: job.Runner, why: job.IndexData['why']) =>
      job.runIndex(ctx, { repo, why }, undefined, never, runner);
    expect(await failed(leak, 'first')).toBe('failed: repowise wrote into the repository: .mcp.json, AGENTS.md');
    expect(job.indexed(ctx)[repo]?.ok).toBe(false);
    expect(job.indexed(ctx)[repo]?.error).toBe('repowise wrote into the repository: .mcp.json, AGENTS.md');
    t3(ctx, [{ id: 'p1', root: repo, ended: iso(ctx.clock + 1) }]);
    ctx.clock += job.DEBOUNCE_S + 60;
    expect(await job.due(ctx)).toEqual([]); // not again at the same state, even after a turn
    // its own files the summary names, and a post-commit hook, count too
    rmSync(join(repo, 'AGENTS.md'));
    rmSync(join(repo, '.mcp.json'));
    writeFileSync(join(repo, 'app.ts'), 'export const a = 2;\n');
    const named: job.Runner = async (...args) => ({ ...(await fake([])(...args)), written: ['CLAUDE.md'] });
    expect(await failed(named, 'changed')).toContain(': CLAUDE.md');
    git(repo, 'commit', '-qam', 'second');
    const hook = fake([], (r) => {
      writeFileSync(join(r, '.git', 'hooks', 'post-commit'), '#!/bin/sh\nrepowise update\n');
    });
    expect(await failed(hook, 'changed')).toContain('post-commit');
  });

  test("the agent's own new files are no leak", async () => {
    const { ctx, repo } = setup();
    writeFileSync(join(repo, 'AGENTS.md'), 'the agent wrote this before');
    const ran: string[][] = [];
    expect(await job.runIndex(ctx, { repo, why: 'first' }, undefined, never, fake(ran))).toBe('indexed');
    expect(status(repo)).toBe('?? AGENTS.md\n');
  });

  test('updates are the graph and git facts only, and an unchanged repository is not run at all', async () => {
    const { ctx, repo } = setup();
    const ran: string[][] = [];
    await job.runIndex(ctx, { repo, why: 'first' }, undefined, never, fake(ran));
    expect(await job.runIndex(ctx, { repo, why: 'changed' }, undefined, never, fake(ran))).toBe('already up to date');
    writeFileSync(join(repo, 'app.ts'), 'export const a = 3;\n');
    expect(await job.runIndex(ctx, { repo, why: 'changed' }, undefined, never, fake(ran))).toBe('updated');
    git(repo, 'commit', '-qam', 'third');
    await job.runIndex(ctx, { repo, why: 'nightly' }, undefined, never, fake(ran));
    expect(ran.map((a) => [a[0], a.includes('--index-only')])).toEqual([
      ['init', false],
      ['update', true],
      ['update', true],
    ]);
  });

  test('a build killed at its memory ceiling fails on its own, its line says so, and only the nightly run retries', async () => {
    const { ctx, repo } = setup();
    const big = join(dirname(repo), 'django');
    const blog = join(dirname(repo), 'blog');
    git(repo, 'clone', '-q', repo, big);
    git(repo, 'clone', '-q', repo, blog);
    t3(ctx, [
      { id: 'p1', root: repo },
      { id: 'p2', root: big },
      { id: 'p3', root: blog },
    ]);
    const oom: job.Runner = async (...args) => ({ ...(await fake([])(...args)), code: 137, oom: true, out: 'killed' });
    const outcome = await job.runIndex(ctx, { repo: big, why: 'first' }, undefined, never, oom);
    expect(outcome).toBe('repowise init killed; the nightly run tries again');
    expect(job.indexed(ctx)[big]?.oom).toBe(job.memoryCeilingMb());
    await job.runIndex(ctx, { repo, why: 'first' }, undefined, never, fake([]));
    const shown = await job.status(ctx, undefined);
    expect([shown.detail, shown.updated]).toEqual(['shop indexed', ctx.now()]);
    expect(shown.notIndexed).toEqual([{ name: 'django', why: job.OUT_OF_MEMORY }]);
    ctx.clock += 60;
    await job.runIndex(ctx, { repo: blog, why: 'first' }, undefined, never, fake([]));
    const two = await job.status(ctx, undefined);
    expect([two.detail, two.updated]).toEqual(['2 projects indexed', ctx.now()]);
    t3(ctx, [{ id: 'p2', root: big, ended: iso(ctx.clock + 1) }]);
    ctx.clock += job.DEBOUNCE_S + 60;
    writeFileSync(join(big, 'app.ts'), 'export const a = 9;\n');
    expect(await job.due(ctx)).toEqual([]); // not after a turn, even changed
    expect(await job.due(ctx, true)).toEqual([{ repo: big, why: 'nightly' }]);
  });

  test('one that ran out of memory under a lower ceiling (or before the ceiling was kept) is tried again at once', async () => {
    const { ctx, repo } = setup();
    t3(ctx, [{ id: 'p1', root: repo }]);
    const ver = await codeindex.version(ctx);
    const write = (entry: object) => {
      mkdirSync(dirname(ctx.paths.codeIndex), { recursive: true });
      writeFileSync(ctx.paths.codeIndex, JSON.stringify({ [repo]: { fingerprint: 'x', at: ctx.clock, ...entry } }));
    };
    write({ ok: false, oom: true, version: ver }); // as written before: the 2560 MB ceiling of then
    expect(job.indexed(ctx)[repo]?.oom).toBe(2560);
    write({ ok: false, oom: job.memoryCeilingMb() - 1, version: ver });
    expect(await job.due(ctx)).toEqual([{ repo, why: 'first' }]);
    write({ ok: false, oom: job.memoryCeilingMb(), version: ver });
    expect(await job.due(ctx)).toEqual([]);
  });

  test('a failed repository is tried again at once under a new repowise, and anything unexpected is kept, never thrown', async () => {
    const { ctx, repo } = setup();
    t3(ctx, [{ id: 'p1', root: repo }]);
    const broken: job.Runner = () => Promise.reject(new Error('disk full'));
    expect(await job.runIndex(ctx, { repo, why: 'first' }, undefined, never, broken)).toBe('failed: disk full');
    expect(job.indexed(ctx)[repo]?.error).toBe('disk full');
    expect(await job.due(ctx)).toEqual([]); // the same repowise, the same state: not again
    expect((await job.status(ctx, undefined)).notIndexed).toEqual([
      { name: 'shop', why: 'disk full; tries again once it changes' },
    ]);
    writeFileSync(ctx.env.repowise, '#!/bin/sh\necho "repowise, version 0.63.0"\n', { mode: 0o755 });
    expect(await job.due(ctx)).toEqual([{ repo, why: 'first' }]);
  });

  test('a program that does not start pauses every build, with one line, until the setup changes', async () => {
    const { ctx, repo } = setup();
    t3(ctx, [{ id: 'p1', root: repo }]);
    const missing = job.spawnRunner(['/nowhere/agent-throttle-run', 'repowise'], () => ({
      limitMs: 10_000,
      memoryMb: 2560,
    }));
    const ran = await missing(['init'], repo, () => undefined, never);
    expect(ran.code).toBe(job.EXIT_MISSING);
    expect(await job.runIndex(ctx, { repo, why: 'first' }, undefined, never, missing)).toStartWith('paused: ');
    expect(job.indexed(ctx)[repo]).toBeUndefined(); // no repository's fault
    expect(await job.due(ctx, true)).toEqual([]);
    const shown = await job.status(ctx, undefined);
    expect([shown.detail, shown.notIndexed]).toEqual(['Indexing is paused', []]);
    expect(shown.paused).toContain('agentctl doctor');
    const health = await job.health(ctx, undefined);
    expect(health.attention?.title).toBe('code index paused');
    // no paths on a phone's line
    expect(health.attention?.detail).toBe('agent-throttle-run could not start; agentctl doctor says how to fix it');
    expect(job.pausedLine(`repowise is not installed at ${ctx.env.repowise}`)).toBe(
      'repowise is missing; agentctl update reinstalls it',
    );
    expect(job.pausedLine('repowise at /x/repowise does not start')).toBe(
      'repowise does not start; agentctl update reinstalls it',
    );
    expect(health.paused).not.toBeNull();
    // a new repowise lifts it
    writeFileSync(ctx.env.repowise, '#!/bin/sh\necho "repowise, version 0.63.0"\n', { mode: 0o755 });
    expect(await job.paused(ctx)).toBe('');
    expect(await job.due(ctx)).toEqual([{ repo, why: 'first' }]);
  });

  test("the agent's summary has counts and one thing to act on, never a project's name", async () => {
    const { ctx, repo } = setup();
    const big = join(dirname(repo), 'secret-project');
    git(repo, 'clone', '-q', repo, big);
    t3(ctx, [
      { id: 'p1', root: repo },
      { id: 'p2', root: big },
    ]);
    const quiet = await job.health(ctx, undefined);
    expect(quiet).toEqual({
      on: true,
      version: '0.62.0',
      projects: 2,
      indexed: 0,
      building: 0,
      queued: 0,
      notIndexed: 0,
      paused: null,
      attention: null,
    });
    await job.runIndex(ctx, { repo, why: 'first' }, undefined, never, fake([]));
    const oom: job.Runner = async (...args) => ({ ...(await fake([])(...args)), code: 137, oom: true });
    await job.runIndex(ctx, { repo: big, why: 'first' }, undefined, never, oom);
    const health = await job.health(ctx, undefined);
    expect([health.indexed, health.notIndexed]).toEqual([1, 1]);
    expect(health.attention).toEqual({
      title: '1 project not indexed',
      detail: 'Open Sign-ins to see which and why',
    });
    expect(JSON.stringify(health)).not.toContain('secret-project');
    await codeindex.turn({ ...testCtx(), paths: ctx.paths }, false);
    expect((await job.health(ctx, undefined)).attention).toBeNull();
  });

  test('the memory watch kills a build over its ceiling and nothing else', async () => {
    const { repo } = setup();
    const hungry = `const b = Buffer.alloc(${300 * 2 ** 20}, 1); await Bun.sleep(30_000); console.log(b.length);`;
    const runner = job.spawnRunner([process.execPath, '-e', hungry, 'repowise'], () => ({
      limitMs: 20_000,
      memoryMb: 150,
      watchMs: 100,
    }));
    const started = Date.now();
    const ran = await runner(['init'], repo, () => undefined, never);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(ran.oom).toBe(true);
    expect(ran.out).toContain('killed over its 150 MB memory ceiling');
  });

  test("the ceiling is 6 GB, or 40% of the agent's own memory limit when that is lower", () => {
    const cgroup = tmp();
    expect(job.memoryCeilingMb(join(cgroup, 'none'))).toBe(6144);
    writeFileSync(join(cgroup, 'memory.max'), 'max\n');
    expect(job.memoryCeilingMb(cgroup)).toBe(6144);
    writeFileSync(join(cgroup, 'memory.max'), `${4 * 2 ** 30}\n`);
    expect(job.memoryCeilingMb(cgroup)).toBe(1638);
    writeFileSync(join(cgroup, 'memory.max'), `${12 * 2 ** 30}\n`);
    expect(job.memoryCeilingMb(cgroup)).toBe(4915);
    writeFileSync(join(cgroup, 'memory.max'), `${24 * 2 ** 30}\n`);
    expect(job.memoryCeilingMb(cgroup)).toBe(6144);
  });

  test('an index still running at the time limit is stopped, and its line says so', async () => {
    const { repo } = setup();
    const slow = job.spawnRunner(['bash', '-c', 'sleep 30', 'repowise'], () => ({ limitMs: 200, memoryMb: 2560 }));
    const started = Date.now();
    const ran = await slow(['init'], repo, () => undefined, never);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(ran.code).not.toBe(0);
    expect(ran.out).toContain('stopped after');
  });

  test('nothing runs while the switch is off, nor in a worktree or a folder that is no repository', async () => {
    const { ctx, repo } = setup();
    const ran: string[][] = [];
    const tree = join(tmp(), 'tree');
    git(repo, 'worktree', 'add', '-q', tree);
    expect(await job.runIndex(ctx, { repo: tree, why: 'first' }, undefined, never, fake(ran))).toContain(
      'main checkout',
    );
    expect(await job.runIndex(ctx, { repo: tmp(), why: 'first' }, undefined, never, fake(ran))).toContain(
      'main checkout',
    );
    await codeindex.turn({ ...testCtx(), paths: ctx.paths }, false);
    expect(await job.runIndex(ctx, { repo, why: 'first' }, undefined, never, fake(ran))).toBe('the code index is off');
    expect(ran).toEqual([]);
    expect(existsSync(join(repo, '.repowise'))).toBe(false);
  });

  test("repowise's progress events read as a percentage over its four stages", () => {
    const lines = [
      '{"v": 1, "event": "stage", "stage": "ingestion"}',
      'not json',
      '{"v": 1, "event": "stage", "stage": "analysis"}',
      '{"v": 1, "event": "phase", "phase": "parse", "completed": 50, "total": 100}',
    ];
    expect(job.readProgress(lines, { stage: 0 }).percent).toBe(37.5);
    const summary = '{"event": "summary", "status": "ready", "files_written": ["AGENTS.md"]}';
    const done = job.readProgress([summary], { stage: 3 });
    expect(done.written).toEqual(['AGENTS.md']);
  });
});

// T3's tables the job reads, with one project per repository.
function t3(ctx: Ctx, projects: FixtureProject[]): void {
  mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
  writeProjects(ctx.paths.t3Db, projects);
}

const iso = (s: number) => new Date(s * 1000).toISOString();

describe('which repositories are due', () => {
  test("new T3 projects' repositories, never deleted projects or folders without a repository", async () => {
    const { ctx, repo } = setup();
    const gone = setup().repo;
    t3(ctx, [
      { id: 'p1', root: repo },
      { id: 'p2', root: gone, deleted: true },
      { id: 'p3', root: tmp() },
      { id: 'p4', root: 'relative/path' },
    ]);
    expect(await job.due(ctx)).toEqual([{ repo, why: 'first' }]);
  });

  test('a changed repository after a chat turn ends, at most every ten minutes; nightly whenever it changed', async () => {
    const { ctx, repo } = setup();
    await job.runIndex(ctx, { repo, why: 'first' }, undefined, never, fake([]));
    const indexedAt = ctx.clock;
    writeFileSync(join(repo, 'app.ts'), 'export const a = 4;\n');
    t3(ctx, [{ id: 'p1', root: repo }]);
    ctx.clock = indexedAt + 3600;
    expect(await job.due(ctx)).toEqual([]); // changed, but no turn ended since
    expect(await job.due(ctx, true)).toEqual([{ repo, why: 'nightly' }]);
    ctx.clock = indexedAt + 60;
    t3(ctx, [{ id: 'p1', root: repo, ended: iso(indexedAt + 30) }]);
    expect(await job.due(ctx)).toEqual([]); // too soon
    ctx.clock = indexedAt + job.DEBOUNCE_S;
    expect(await job.due(ctx)).toEqual([{ repo, why: 'changed' }]);
    git(repo, 'checkout', '-q', 'app.ts'); // back as it was indexed
    expect(await job.due(ctx)).toEqual([]);
    await codeindex.turn({ ...testCtx(), paths: ctx.paths }, false);
    writeFileSync(join(repo, 'app.ts'), 'export const a = 5;\n');
    expect(await job.due(ctx, true)).toEqual([]);
  });

  test('without repowise nothing is due and a job runs nothing', async () => {
    const { ctx, repo } = setup();
    ctx.env.repowise = join(tmp(), 'repowise');
    t3(ctx, [{ id: 'p1', root: repo }]);
    expect(await job.due(ctx, true)).toEqual([]);
    const ran: string[][] = [];
    expect(await job.runIndex(ctx, { repo, why: 'first' }, undefined, never, fake(ran))).toContain('not installed');
    expect(ran).toEqual([]);
  });
});

describe('the lowest priority', () => {
  test('nice 19 and idle I/O; in an agent through the throttle broker, on the host agent without one', () => {
    expect(job.lowest('/opt/rw', '/usr/local/bin/agent-throttle-run')).toEqual([
      '/usr/local/bin/agent-throttle-run',
      'repowise',
      'ionice',
      '-c3',
      '/opt/rw',
    ]);
    expect(job.lowest('/opt/rw', null)).toEqual(['nice', '-n', '19', 'ionice', '-c3', '/opt/rw']);
  });
});

const socket = process.env['AGENTLAB_TEST_QUEUE'];

describe.skipIf(!socket)('the code index queue', () => {
  let queue: Queue;

  beforeEach(async () => {
    queue = queueOf(CODE_INDEX, connection(socket));
    await obliterateAll(queue);
  });

  afterEach(async () => {
    await obliterateAll(queue);
    await queue.close();
  });

  test('a repository waiting for its index is not added twice; the nightly schedule is set once', async () => {
    await job.enqueue(queue, [{ repo: '/workspace/shop', why: 'first' }]);
    await job.enqueue(queue, [
      { repo: '/workspace/shop', why: 'changed' },
      { repo: '/workspace/blog', why: 'first' },
    ]);
    const waiting = (await queue.getJobs(['waiting'])).map((j) => codeIndex.schema.parse(j.data));
    expect(waiting.toSorted((a, b) => a.repo.localeCompare(b.repo))).toEqual([
      { repo: '/workspace/blog', why: 'first' },
      { repo: '/workspace/shop', why: 'first' },
    ]);
    await job.scheduleNightly(queue);
    await job.scheduleNightly(queue);
    const schedulers = await queue.getJobSchedulers();
    expect(schedulers.map((s) => s.pattern)).toEqual([job.NIGHTLY]);
  });

  test('at start the queue is cleared: old failed jobs go, and a repository held by an old job is queued again', async () => {
    // a job of before: failed and kept
    await queue.add(codeIndex.name, { repo: '/workspace/blog', why: 'first' });
    const worker = workerOf(
      CODE_INDEX,
      [
        handle(codeIndex, () => {
          throw new Error('Executable not found in $PATH');
        }),
      ],
      connection(socket),
    );
    try {
      await until(
        () => queue.getFailedCount(),
        (n) => n === 1,
      );
    } finally {
      await worker.close();
    }
    await job.enqueue(queue, [{ repo: '/workspace/shop', why: 'first' }]);
    await job.clearIndexQueue(queue);
    expect(await queue.getJobCounts('failed', 'waiting', 'delayed', 'active')).toEqual({
      failed: 0,
      waiting: 0,
      delayed: 0,
      active: 0,
    });
    await job.enqueue(queue, [{ repo: '/workspace/shop', why: 'first' }]);
    expect((await queue.getJobs(['waiting'])).map((j) => codeIndex.schema.parse(j.data).repo)).toEqual([
      '/workspace/shop',
    ]);
  });

  test('a job that fails anyway is not kept, and is not tried again', () => {
    expect(codeIndex.options).toMatchObject({ attempts: 1, removeOnFail: true });
  });

  test("the switch's line names the repository being indexed and its progress", async () => {
    const ctx = testCtx();
    expect((await job.status(ctx, queue)).detail).toContain('indexed in the background');
    let finish = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const worker = workerOf(
      CODE_INDEX,
      [
        handle(codeIndex, async (_data, j) => {
          await j.updateProgress(40);
          await held;
        }),
      ],
      connection(socket),
    );
    try {
      await job.enqueue(queue, [{ repo: '/workspace/shop', why: 'first' }]);
      const line = await until(
        async () => (await job.status(ctx, queue)).detail,
        (d) => d === 'Indexing shop · 40%',
      );
      expect(line).toBe('Indexing shop · 40%');
    } finally {
      finish();
      await worker.close();
    }
  });
});
