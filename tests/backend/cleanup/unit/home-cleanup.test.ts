// The cleanup in homes: caches trimmed (caches.ts) and the host agent's idle T3 worktrees removed (hostagent.ts), with
// real git repositories made in temporary folders.
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import type { WorktreeUse } from '@agentlab/core/runtime';
import { DAY_MS, HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { CleanupCachesService } from '#backend/src/features/cleanup/caches.service.ts';
import { CleanupHostagentService, type CleanupHostagent } from '#backend/src/features/cleanup/hostagent.service.ts';
import { CleanupLeftoversService } from '#backend/src/features/cleanup/leftovers.service.ts';
import { CleanupLogService } from '#backend/src/features/cleanup/log.service.ts';
import { CleanupScanService } from '#backend/src/features/cleanup/scan.service.ts';
import { CleanupService } from '#backend/src/features/cleanup/service.ts';
import { CACHE_DAYS } from '#backend/src/features/cleanup/utils/caches.ts';
import { T3_TREES } from '#backend/src/features/cleanup/utils/hostagent.ts';
import { CleanupWalkService } from '#backend/src/features/cleanup/walk.service.ts';
import { run } from '#backend/src/core/run.ts';
import type { Host } from '#backend/src/core/host-context.ts';
import { accountsAnswer, fakeHost, worktreesAnswer, write } from '#tests/backend/support/host/helpers.ts';

const DAY = DAY_MS;
const caches = CleanupCachesService.make(CleanupWalkService.make());
const trimCaches = (...args: Parameters<typeof caches.trim>): Promise<CleanupItem[]> =>
  Effect.runPromise(caches.trim(...args));
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}

// A file `ageDays` old (read and written then).
function put(path: string, ageDays: number, bytes = 8192): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, 7));
  age(path, ageDays);
  return path;
}

// utimes takes epoch seconds
function age(path: string, days: number): void {
  const t = (Date.now() - days * DAY) / SECOND_MS;
  utimesSync(path, t, t);
}

describe('caches', () => {
  function home(): string {
    const base = temp('caches-');
    const h = join(base, 'home');
    put(join(h, '.bun/install/cache/old@1.0.0@@@1/index.js'), 30);
    put(join(h, '.bun/install/cache/fresh@1.0.0@@@1/index.js'), 1);
    const used = put(join(h, '.bun/install/cache/used@1.0.0@@@1/index.js'), 30);
    mkdirSync(join(h, 'app/node_modules/used'), { recursive: true });
    linkSync(used, join(h, 'app/node_modules/used/index.js')); // an install links it: in use, and frees nothing
    for (const d of ['old@1.0.0@@@1', 'fresh@1.0.0@@@1', 'used@1.0.0@@@1']) age(join(h, '.bun/install/cache', d), 30);
    age(join(h, '.bun/install/cache/fresh@1.0.0@@@1'), 1);
    put(join(h, '.cache/pip/http/a'), 30);
    for (const b of ['chromium-1248', 'chromium-1255', 'webkit-2388']) {
      put(join(h, '.cache/ms-playwright', b, 'x'), 30);
      age(join(h, '.cache/ms-playwright', b), 30);
    }
    for (const v of ['2.1.334', '2.1.339']) put(join(h, '.local/share/claude/versions', v), 30);
    put(join(h, '.claude/projects/p/old.jsonl'), 90); // a transcript, not a cache
    put(join(base, 'outside/keep'), 30);
    symlinkSync(join(base, 'outside'), join(h, '.cache/pip/link')); // a link planted in a cache is removed, not followed
    age(join(h, '.cache/pip/http'), 30);
    return base;
  }

  test("entries untouched for days go, bun's only when no install links them, versions but the newest", async () => {
    const base = home();
    const h = join(base, 'home');
    const dry = await trimCaches(base, 'home', 'sara', true, false);
    expect(dry.map((i) => i.name)).toEqual([
      '1 entries of ~/.bun/install/cache',
      '1 entries of ~/.cache/pip',
      '1 older entries of ~/.cache/ms-playwright',
      '1 older entries of ~/.local/share/claude/versions',
    ]);
    expect(dry[0]?.bytes).toBeGreaterThanOrEqual(8192);
    expect(existsSync(join(h, '.bun/install/cache/old@1.0.0@@@1'))).toBe(true); // a dry run only lists

    const done = await trimCaches(base, 'home', 'sara', false, false);
    expect(done.map((i) => i.name)).toEqual(dry.map((i) => i.name));
    expect(done.every((i) => i.outcome === 'cleaned' && i.agent === 'sara')).toBe(true);
    expect(done[2]?.why).toContain(`untouched ${CACHE_DAYS} days`);
    for (const gone of [
      '.bun/install/cache/old@1.0.0@@@1',
      '.cache/pip/http',
      '.cache/ms-playwright/chromium-1248',
      '.local/share/claude/versions/2.1.334',
    ])
      expect(existsSync(join(h, gone))).toBe(false);
    for (const kept of [
      '.bun/install/cache/fresh@1.0.0@@@1',
      '.bun/install/cache/used@1.0.0@@@1',
      '.cache/pip/link', // touched now: it was just made
      '.cache/ms-playwright/chromium-1255',
      '.cache/ms-playwright/webkit-2388',
      '.local/share/claude/versions/2.1.339',
      '.claude/projects/p/old.jsonl',
    ])
      expect(existsSync(join(h, kept))).toBe(true);
    expect(existsSync(join(base, 'outside/keep'))).toBe(true);
  });

  test('past its cap, age does not matter, but what is in use or newest stays', async () => {
    const base = home();
    const h = join(base, 'home');
    const items = await trimCaches(base, 'home', 'sara', false, true);
    expect(items[0]?.why).toContain('past its storage cap');
    expect(existsSync(join(h, '.bun/install/cache/fresh@1.0.0@@@1'))).toBe(false);
    expect(existsSync(join(h, '.bun/install/cache/used@1.0.0@@@1'))).toBe(true);
    expect(existsSync(join(h, '.cache/pip/link'))).toBe(false);
    expect(existsSync(join(base, 'outside/keep'))).toBe(true);
    expect(existsSync(join(h, '.cache/ms-playwright/chromium-1255'))).toBe(true);
    expect(existsSync(join(h, '.local/share/claude/versions/2.1.339'))).toBe(true);
  });

  test('a cache that is a link is never walked', async () => {
    const base = temp('caches-');
    put(join(base, 'outside/x/a'), 30);
    mkdirSync(join(base, 'home/.cache'), { recursive: true });
    symlinkSync(join(base, 'outside'), join(base, 'home/.cache/pip'));
    expect(await trimCaches(base, 'home', 'sara', false, true)).toEqual([]);
    expect(existsSync(join(base, 'outside/x/a'))).toBe(true);
  });
});

const hasGit = Bun.which('git') !== null;

describe.skipIf(!hasGit)("the host agent's T3 worktrees", () => {
  const ident = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
  function git(args: string[], cwd: string): string {
    const p = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, ...ident } });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString();
  }
  const gitRun = (args: string[]): Promise<{ code: number; out: string }> => run(['git', ...args]);
  const hostagent = (host: Host): CleanupHostagent =>
    CleanupHostagentService.make(host, caches, CleanupWalkService.make());
  const pruneTrees = (...args: Parameters<CleanupHostagent['pruneTrees']>): Promise<CleanupItem[]> =>
    Effect.runPromise(hostagent(fakeHost().host).pruneTrees(...args));

  const NAMES = ['archived', 'stale', 'fresh', 'running', 'dirty', 'unpushed', 'orphan-old', 'orphan-new'];

  // A home with a repository (pushed to a remote), a worktree per case and what its Accounts app says uses which.
  function setup(): {
    folder: string;
    home: string;
    now: number;
    tree: (name: string) => string;
    uses: Map<string, WorktreeUse>;
  } {
    const folder = temp('hostagent-');
    const home = join(folder, 'home');
    mkdirSync(home);
    const now = Date.now();
    const remote = join(home, 'remote.git');
    git(['init', '-q', '--bare', '-b', 'main', remote], home);
    const repo = join(home, 'src/app');
    mkdirSync(repo, { recursive: true });
    git(['init', '-q', '-b', 'main'], repo);
    writeFileSync(join(repo, 'README'), 'hi\n');
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
    git(['add', '.'], repo);
    git(['commit', '-qm', 'one'], repo);
    git(['remote', 'add', 'origin', remote], repo);
    git(['push', '-q', 'origin', 'main'], repo);
    const tree = (name: string): string => join(home, T3_TREES, 'app', name);
    for (const name of NAMES) git(['worktree', 'add', '-q', '--detach', tree(name)], repo);
    write(join(tree('dirty'), 'notes.txt'), 'unsaved');
    write(join(tree('archived'), 'node_modules/x/index.js'), 'ignored: an install brings it back');
    writeFileSync(join(tree('unpushed'), 'b'), 'b');
    git(['add', 'b'], tree('unpushed'));
    git(['commit', '-qm', 'two'], tree('unpushed'));
    const gitDir = git(['rev-parse', '--absolute-git-dir'], tree('orphan-old')).trim();
    for (const f of ['index', 'HEAD', 'logs/HEAD']) {
      if (existsSync(join(gitDir, f)))
        utimesSync(join(gitDir, f), (now - 10 * DAY) / SECOND_MS, (now - 10 * DAY) / SECOND_MS);
    }
    const use = (open: number, ranDaysAgo: number, running = false): WorktreeUse => ({
      done: running ? null : now - ranDaysAgo * DAY,
      running,
      open,
      last: now - ranDaysAgo * DAY,
    });
    const uses = new Map<string, WorktreeUse>([
      [tree('archived'), use(0, 1)],
      [tree('stale'), use(1, 10)],
      [tree('fresh'), use(1, 1)],
      [tree('running'), use(0, 30, true)],
      [tree('dirty'), use(0, 1)],
      [tree('unpushed'), use(0, 1)],
    ]);
    return { folder, home, now, tree, uses };
  }

  const byName = (items: { name: string; outcome: string; why: string }[]): Record<string, string> =>
    Object.fromEntries(items.map((i) => [i.name.replace('app/', ''), `${i.outcome}: ${i.why}`]));

  test('an idle worktree with nothing unsaved goes; the rest are listed with why', async () => {
    const { home, now, tree, uses } = setup();
    const dry = await pruneTrees(gitRun, home, 'host', uses, true, now);
    const expected = {
      archived: 'cleaned: its chats are archived or deleted',
      stale: 'cleaned: no chat ran in it for 7 days',
      fresh: 'skipped: its chat ran 1 d ago',
      running: 'skipped: its chat is running',
      dirty: 'skipped: 1 uncommitted or untracked changes',
      unpushed: 'skipped: 1 commits on no remote branch',
      'orphan-old': 'cleaned: no chat knows it',
      'orphan-new': 'skipped: no chat knows it, and git changed it 1 h ago',
    };
    expect(byName(dry)).toEqual(expected);
    for (const name of NAMES) expect(existsSync(tree(name))).toBe(true);

    const done = await pruneTrees(gitRun, home, 'host', uses, false, now);
    expect(byName(done)).toEqual(expected);
    expect(done.find((i) => i.name === 'app/archived')?.bytes).toBeGreaterThan(0);
    for (const name of ['archived', 'stale', 'orphan-old']) expect(existsSync(tree(name))).toBe(false);
    for (const name of ['fresh', 'running', 'dirty', 'unpushed', 'orphan-new'])
      expect(existsSync(tree(name))).toBe(true);
    const listed = git(['worktree', 'list', '--porcelain'], join(home, 'src/app'));
    expect(listed).not.toContain(tree('archived'));
    expect(listed).toContain(tree('fresh'));
  });

  test("without its T3's answer every worktree stays", async () => {
    const { home, now, tree } = setup();
    const items = await pruneTrees(gitRun, home, 'host', undefined, false, now);
    expect(items.every((i) => i.outcome === 'skipped' && i.why === "T3's database cannot be read")).toBe(true);
    expect(existsSync(tree('archived'))).toBe(true);
  });

  test('the cleanup reaches the host agent through cluster.json, and the report says so', async () => {
    const { folder, tree, uses } = setup();
    const fake = fakeHost({ cluster: { agents: [], host_agent: { id: 'host', folder } } });
    // the agent's wire holds epoch seconds
    const wire = Object.fromEntries(
      [...uses].map(([path, u]) => [
        path,
        { ...u, done: u.done === null ? null : u.done / SECOND_MS, last: u.last / SECOND_MS },
      ]),
    );
    fake.answer = (cmd, opts) =>
      cmd.at(-1)?.endsWith('/api/t3/worktrees') ? accountsAnswer({ known: true, trees: wire }) : run(cmd, opts);
    const own = hostagent(fake.host);
    const items = await Effect.runPromise(own.tidy(true));
    expect(items.some((i) => i.agent === 'host' && i.name === 'app/stale' && i.outcome === 'cleaned')).toBe(true);
    const cleanup = CleanupService.make(
      fake.host,
      {
        tidy: () => Effect.succeed({ lines: [], freed: 0, items: [] }),
        trim: () => Effect.succeed([]),
        compact: () => Effect.succeed(''),
      },
      own,
      { ...CleanupLeftoversService.make(fake.host), all: () => Effect.succeed([]) },
      CleanupLogService.make(fake.host),
    );
    const real = await Effect.runPromise(cleanup.run(false));
    expect(real.report).toContain('host agent: removed 3 worktrees, trimmed 0 caches (0.0 GB)');
    expect(existsSync(tree('stale'))).toBe(false);
  });
});

describe("an agent's own T3 worktrees", () => {
  test("worktrees in the agent's home are found too, by their path in the agent", async () => {
    const fake = fakeHost();
    const root = temp('wt-');
    const now = Date.now();
    write(join(root, 'home/.t3/worktrees/app/t3-1/.git'), '');
    write(join(root, 'workspace/worktrees/app/t3-2/.git'), '');
    const done = { '/home/agent/.t3/worktrees/app/t3-1': now - 20 * HOUR_MS, '/workspace/worktrees/app/t3-2': null };
    fake.answer = () => worktreesAnswer(done);
    expect(await Effect.runPromise(CleanupScanService.make(fake.host).idleWorktrees('sara', 'c1', root, now))).toEqual([
      '/home/agent/.t3/worktrees/app/t3-1',
    ]);
  });
});
