import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { lockTree } from '@agentlab/platform/files/tree-lock';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { ToolboxWorktreeService } from '#backend/src/features/toolbox/worktree.service.ts';
import type { Options } from '#backend/src/features/toolbox/utils/worktree.ts';

const GIT = Bun.which('git') ?? 'git';
const ROOT = join(import.meta.dir, '..', '..', '..', '..');
const ENV = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };

let tmp = '';
let upstream = ''; // the bare repository `origin` names
let other = ''; // another person's clone, whose pushes make ours old
let repo = ''; // our main checkout
let errors: string[] = [];

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync([GIT, ...args], { cwd, env: { ...process.env, ...ENV }, stderr: 'pipe' });
  if (p.exitCode) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
}

const rev = (cwd: string, ref = 'HEAD') => git(cwd, 'rev-parse', ref);

function commit(cwd: string, file: string): string {
  writeFileSync(join(cwd, file), file);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', file);
  return rev(cwd);
}

// Somebody else's work lands on origin's main: the commit we don't have yet.
function land(file: string): string {
  const sha = commit(other, file);
  git(other, 'push', '-q', 'origin', 'main');
  return sha;
}

const opts = (more: Partial<Options> = {}): Options => ({
  git: GIT,
  clone: ['cp', '-a'],
  subvolume: ['mkdir'],
  snapshot: ['cp', '-a'],
  refreshLater: () => Effect.void,
  keepLater: () => Effect.void,
  cwd: repo,
  err: (t) => errors.push(t),
  proc: join(tmp, 'proc'),
  agent: false,
  chat: '',
  protect: true,
  quietMs: 0,
  fetchMs: 5000,
  ...more,
});

const run = (argv: string[], more: Partial<Options> = {}): number =>
  Effect.runSync(Effect.flatMap(ToolboxWorktreeService.make(opts(more)), (s) => s.run(argv)));

// `git worktree add -b topic <path> [start]`, and the commit the new worktree is at.
function topic(start?: string, more: Partial<Options> = {}, name = 'topic'): string {
  const wt = join(tmp, name);
  expect(run(['add', '-b', name, wt, ...(start === undefined ? [] : [start])], more)).toBe(0);
  return rev(wt);
}

let first = '';

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'base-')));
  errors = [];
  upstream = join(tmp, 'upstream.git');
  other = join(tmp, 'other');
  repo = join(tmp, 'main');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', upstream);
  git(tmp, 'clone', '-q', upstream, other);
  git(other, 'checkout', '-q', '-b', 'main');
  first = commit(other, 'one');
  git(other, 'push', '-q', 'origin', 'main');
  git(tmp, 'clone', '-q', upstream, repo);
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

test('a worktree a chat makes by hand is noted as its own, one T3 or a person makes is not', () => {
  const mark = (name: string) => join(repo, '.git', 'worktrees', name, 'agentlab-chat');
  topic(undefined, { agent: true, chat: 'chat-1' }, 'mine');
  topic(undefined, { agent: false, chat: 'chat-1' }, 'theirs');
  expect(readFileSync(mark('mine'), 'utf8')).toBe('chat-1');
  expect(existsSync(mark('theirs'))).toBe(false);
});

describe('a new branch from an old main', () => {
  let latest = '';
  beforeEach(() => {
    latest = land('two');
  });

  for (const start of ['main', 'refs/heads/main', 'HEAD', undefined]) {
    test(`starts at origin's: ${start ?? 'no start point'}`, () => {
      expect(topic(start)).toBe(latest);
      expect(errors.join('')).toContain('starting at origin/main');
    });
  }

  test("starts at origin's when an agent names main too, and gets no upstream", () => {
    expect(topic('main', { agent: true })).toBe(latest);
    expect(() => git(repo, 'config', 'branch.topic.merge')).toThrow();
  });

  test('a worktree without -b gets a branch of its own name, at the fresh base', () => {
    expect(run(['add', join(tmp, 'fix-it')])).toBe(0);
    expect(git(join(tmp, 'fix-it'), 'symbolic-ref', '--short', 'HEAD')).toBe('fix-it');
    expect(rev(join(tmp, 'fix-it'))).toBe(latest);
  });

  test("T3's branch for a worktree starts there too", () => {
    expect(run(['branch', 't3/abc', 'refs/heads/main'])).toBe(0);
    expect(rev(repo, 't3/abc')).toBe(latest);
  });

  test('a fetched origin/main named as the start is fetched first', () => {
    expect(topic('origin/main')).toBe(latest);
    expect(errors).toEqual([]);
  });

  test('local main is brought forward, with its files where it is checked out clean', () => {
    topic('main');
    expect(rev(repo)).toBe(latest);
    expect(existsSync(join(repo, 'two'))).toBe(true);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  test('local main is brought forward where it is checked out nowhere', () => {
    git(repo, 'checkout', '-q', '-b', 'feat');
    topic('main');
    expect(rev(repo, 'main')).toBe(latest);
  });

  test('a main checkout with a changed file keeps its main', () => {
    writeFileSync(join(repo, 'one'), 'edited');
    expect(topic('main')).toBe(latest);
    expect(rev(repo)).toBe(first);
    expect(readFileSync(join(repo, 'one'), 'utf8')).toBe('edited');
  });

  test('main with commits of its own is a chosen base, and stays', () => {
    const own = commit(repo, 'mine');
    expect(topic('main')).toBe(own);
    expect(rev(repo, 'main')).toBe(own);
  });

  test('an older main as a commit: T3 means main, an agent means the commit', () => {
    topic('main'); // local main has moved on since `first` was read
    expect(topic(first, {}, 'by-t3')).toBe(latest);
    expect(topic(first, { agent: true }, 'by-agent')).toBe(first);
  });

  test('a tag, another branch and a detached checkout stay where asked', () => {
    git(repo, 'update-ref', 'refs/tags/v1', first);
    git(repo, 'branch', 'side');
    expect(topic('v1', {}, 'a')).toBe(first);
    expect(topic('side', {}, 'b')).toBe(first);
    expect(run(['add', '--detach', join(tmp, 'c'), 'main'])).toBe(0);
    expect(rev(join(tmp, 'c'))).toBe(first);
    expect(run(['add', join(tmp, 'd'), 'side2'])).not.toBe(0); // a branch that isn't there is git's own answer
  });

  test('an existing branch is checked out as it is', () => {
    git(repo, 'branch', 'kept', first);
    expect(run(['add', join(tmp, 'kept')])).toBe(0);
    expect(rev(join(tmp, 'kept'))).toBe(first);
  });

  test("a linked worktree's own commit is its chat's choice", () => {
    expect(run(['add', '--detach', join(tmp, 'parent'), 'main'])).toBe(0);
    expect(topic(undefined, { cwd: join(tmp, 'parent') })).toBe(first);
  });

  test("without a network it starts from the refs that are there, and doesn't fail", () => {
    git(repo, 'remote', 'set-url', 'origin', join(tmp, 'gone'));
    expect(topic('main')).toBe(first);
  });

  test('a fetch that hangs is stopped', () => {
    git(repo, 'config', 'protocol.ext.allow', 'always');
    git(repo, 'remote', 'set-url', 'origin', 'ext::sleep 20');
    const before = Date.now();
    expect(topic('main', { fetchMs: 500 })).toBe(first);
    expect(Date.now() - before).toBeLessThan(10_000);
  });
});

describe('a main checkout left on another branch', () => {
  let stale = '';
  let latest = '';
  beforeEach(() => {
    git(repo, 'checkout', '-q', '-b', 'feat/x');
    stale = commit(repo, 'feature');
    git(repo, 'push', '-q', 'origin', 'feat/x');
    latest = land('two');
  });

  test("is not where T3's new chats start: by branch or by commit", () => {
    expect(topic('refs/heads/feat/x', {}, 'a')).toBe(latest);
    expect(topic(stale, {}, 'b')).toBe(latest);
    expect(topic(undefined, {}, 'c')).toBe(latest);
    expect(rev(repo)).toBe(stale); // the checkout itself is left
  });

  test('an agent naming that branch or commit gets it', () => {
    expect(topic('feat/x', { agent: true }, 'a')).toBe(stale);
    expect(topic(stale, { agent: true }, 'b')).toBe(stale);
    expect(topic(undefined, { agent: true }, 'c')).toBe(latest); // naming nothing chose nothing
  });

  test('keeps being the start while it holds work that is on no remote', () => {
    const local = commit(repo, 'unpushed');
    expect(topic('feat/x', {}, 'a')).toBe(local);
    expect(topic(undefined, {}, 'b')).toBe(local);
  });

  const follow = (more: Partial<Options> = {}) => {
    expect(run(['follow', tmp], more)).toBe(0);
  };
  const on = () => git(repo, 'branch', '--show-current');

  test('goes back to main and up to origin when nothing there can be lost, and keeps the branch', () => {
    follow();
    expect([on(), rev(repo)]).toEqual(['main', latest]);
    expect(rev(repo, 'feat/x')).toBe(stale);
    expect(errors.join('')).toContain(`${repo} was left on feat/x: back on main`);
  });

  test.each([
    [
      'an edited file',
      () => {
        writeFileSync(join(repo, 'one'), 'edited');
      },
    ],
    [
      'an untracked file',
      () => {
        writeFileSync(join(repo, 'new'), 'x');
      },
    ],
    [
      'a commit on no remote',
      () => {
        commit(repo, 'unpushed');
      },
    ],
    [
      'a merge under way',
      () => {
        writeFileSync(join(repo, '.git', 'MERGE_HEAD'), `${stale}\n`);
      },
    ],
    [
      'somebody working in it',
      () => {
        mkdirSync(join(tmp, 'proc', '77'), { recursive: true });
        symlinkSync(join(repo, 'src'), join(tmp, 'proc', '77', 'cwd'));
      },
    ],
  ])('stays with %s', (_, make) => {
    make();
    follow();
    expect(on()).toBe('feat/x');
  });

  test('stays while its HEAD moved within a day, and while the setting is off', () => {
    follow({ protect: false });
    expect([on(), rev(repo, 'refs/heads/main')]).toEqual(['feat/x', first]);
    follow({ quietMs: DAY_MS });
    expect([on(), rev(repo, 'refs/heads/main')]).toEqual(['feat/x', latest]); // main itself still follows
  });
});

describe('the regular pass', () => {
  const follow = () => run(['follow', tmp]);

  test('brings every main checkout of the workspace up to origin, and leaves worktree folders alone', () => {
    const latest = land('two');
    git(tmp, 'clone', '-q', upstream, join(tmp, 'group', 'nested'));
    git(join(tmp, 'group', 'nested'), 'reset', '-q', '--hard', first);
    git(tmp, 'clone', '-q', upstream, join(tmp, 'worktrees', 'clone'));
    git(join(tmp, 'worktrees', 'clone'), 'reset', '-q', '--hard', first);
    expect(follow()).toBe(0);
    expect([rev(repo), rev(join(tmp, 'group', 'nested'))]).toEqual([latest, latest]);
    expect(rev(join(tmp, 'worktrees', 'clone'))).toBe(first);
  });

  test('leaves a checkout that is changed, has its own commits, or is being indexed', () => {
    land('two');
    writeFileSync(join(repo, 'one'), 'edited');
    follow();
    expect(rev(repo)).toBe(first);
    git(repo, 'checkout', '-q', 'one');
    const unlock = lockTree(join(repo, '.git'));
    rmSync(join(repo, '.git', 'agentlab-fetched'));
    follow();
    expect(rev(repo)).toBe(first);
    unlock?.();
    const own = commit(repo, 'mine');
    follow();
    expect(rev(repo)).toBe(own);
  });
});

test('a repository without origin is left alone', () => {
  git(repo, 'remote', 'remove', 'origin');
  expect(topic('main')).toBe(first);
  expect(errors).toEqual([]);
});

test('many worktrees made at once share one fetch, and all start fresh', async () => {
  const latest = land('two');
  const log = join(tmp, 'git.log');
  const wrapper = join(tmp, 'git');
  writeFileSync(wrapper, `#!/bin/sh\necho "$*" >> ${log}\nexec ${GIT} "$@"\n`);
  chmodSync(wrapper, 0o755);
  const tool = join(ROOT, 'apps', 'backend', 'src', 'entry', 'agent-tools', 'agent-git-worktree.ts');
  const env = { ...process.env, ...ENV, AGENT_REAL_GIT: wrapper, AGENT_TOOL_SHELL: '', AGENT_GIT_SHELL: '' };
  const made = [1, 2, 3, 4].map((n) =>
    Bun.spawn([process.execPath, tool, 'add', '-b', `t${n}`, join(tmp, `t${n}`), 'main'], {
      cwd: repo,
      env,
      stdout: 'ignore',
      stderr: 'ignore',
    }),
  );
  expect(await Promise.all(made.map((p) => p.exited))).toEqual([0, 0, 0, 0]);
  expect([1, 2, 3, 4].map((n) => rev(join(tmp, `t${n}`)))).toEqual([latest, latest, latest, latest]);
  expect(
    readFileSync(log, 'utf8')
      .split('\n')
      .filter((l) => l.includes(' fetch ')),
  ).toHaveLength(1);
});
