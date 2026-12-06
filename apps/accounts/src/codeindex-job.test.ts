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
    const failed = (runner: job.Runner, why: job.IndexData['why']) =>
      job.runIndex(ctx, { repo, why }, undefined, never, runner).then(() => 'it passed', String);
    expect(await failed(leak, 'first')).toBe(`UnrecoverableError: repowise wrote into ${repo}: .mcp.json, AGENTS.md`);
    expect(job.indexed(ctx)[repo]?.ok).toBe(false);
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
    git(repo, 'clone', '-q', repo, big);
    const oom: job.Runner = async (...args) => ({ ...(await fake([])(...args)), code: 137, oom: true });
    const outcome = await job.runIndex(ctx, { repo: big, why: 'first' }, undefined, never, oom).then(String, String);
    expect(outcome).toStartWith('UnrecoverableError: repowise init');
    expect(outcome).toEndWith('the nightly run tries again');
    await job.runIndex(ctx, { repo, why: 'first' }, undefined, never, fake([]));
    const shown = await job.status(ctx, undefined);
    expect([shown.detail, shown.updated]).toEqual(['shop indexed', ctx.now()]);
    expect(shown.notIndexed).toEqual([{ name: 'django', why: job.OUT_OF_MEMORY }]);
    ctx.clock += 60;
    await job.runIndex(ctx, { repo: setup().repo, why: 'first' }, undefined, never, fake([]));
    const two = await job.status(ctx, undefined);
    expect([two.detail, two.updated]).toEqual(['2 projects indexed', ctx.now()]);
    t3(ctx, [{ id: 'p1', root: big, ended: iso(ctx.clock + 1) }]);
    ctx.clock += job.DEBOUNCE_S + 60;
    writeFileSync(join(big, 'app.ts'), 'export const a = 9;\n');
    expect(await job.due(ctx)).toEqual([]); // not after a turn, even changed
    expect(await job.due(ctx, true)).toEqual([{ repo: big, why: 'nightly' }]);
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

  test("the ceiling is 2.5 GB, or 40% of the agent's own memory limit when that is lower", () => {
    const cgroup = tmp();
    expect(job.memoryCeilingMb(join(cgroup, 'none'))).toBe(2560);
    writeFileSync(join(cgroup, 'memory.max'), 'max\n');
    expect(job.memoryCeilingMb(cgroup)).toBe(2560);
    writeFileSync(join(cgroup, 'memory.max'), `${4 * 2 ** 30}\n`);
    expect(job.memoryCeilingMb(cgroup)).toBe(1638);
    writeFileSync(join(cgroup, 'memory.max'), `${24 * 2 ** 30}\n`);
    expect(job.memoryCeilingMb(cgroup)).toBe(2560);
  });

  test('an index still running at the time limit is stopped, and the job fails saying so', async () => {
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
