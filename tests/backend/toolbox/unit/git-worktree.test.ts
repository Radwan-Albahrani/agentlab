import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Effect } from 'effect';
import { ToolboxWorktreeService } from '#backend/src/features/toolbox/worktree.service.ts';
import { dependencies, KEPT, KEPT_MOST, type Options } from '#backend/src/features/toolbox/utils/worktree.ts';

const main = (argv: readonly string[], opts: Options): number =>
  Effect.runSync(Effect.flatMap(ToolboxWorktreeService.make(opts), (s) => s.run(argv)));

const GIT = Bun.which('git');
const IMAGE = join(import.meta.dir, '..', '..', '..', '..', 'image');
const ENV = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };

let tmp = '';
let repo = '';
let errors: string[] = [];
let later: string[] = [];

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync([GIT ?? 'git', ...args], { cwd, env: { ...process.env, ...ENV }, stderr: 'pipe' });
  if (p.exitCode) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function files(path: string): Set<string> {
  const out = new Set<string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === '.git') continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.add(relative(path, full));
    }
  };
  walk(path);
  return out;
}

const opts = (clone = ['cp', '-a']): Options => ({
  git: GIT ?? 'git',
  clone, // this test disk has no reflinks: the same steps, copied
  subvolume: ['mkdir'], // nor subvolumes
  snapshot: ['cp', '-a'],
  keepLater: (checkout) => Effect.sync(() => void later.push(checkout)),
  cwd: repo,
  err: (t) => errors.push(t),
});

const kept = () => join(repo, '.git', KEPT);
const read = (path: string) => readFileSync(path, 'utf8');
const commit = (cwd: string, message: string) => {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
};
const add = (name: string, ref = 'main', options = opts()) => {
  expect(main(['add', '--detach', join(tmp, name), ref], options)).toBe(0);
  return join(tmp, name);
};
// An install in `checkout`: the package it writes, and the marker a later one is told apart by.
const install = (checkout: string, name: string) => {
  write(join(checkout, 'node_modules', name, 'index.js'), name);
  const now = new Date(Date.now() + 5000);
  utimesSync(join(checkout, 'node_modules'), now, now);
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'worktree-'));
  repo = join(tmp, 'main');
  errors = [];
  later = [];
  mkdirSync(repo);
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(!GIT)('with git', () => {
  // A main checkout with installed dependencies, a build cache, untracked junk and an uncommitted edit, and a commit
  // ahead of it for the new worktree.
  beforeEach(() => {
    git(repo, 'init', '-q', '-b', 'main');
    write(`${repo}/.gitignore`, 'node_modules\n.turbo/\ndist/\n');
    write(`${repo}/package.json`, '{}');
    write(`${repo}/bun.lock`, 'one');
    write(`${repo}/apps/web/package.json`, '{}');
    write(`${repo}/app.js`, 'v1');
    write(`${repo}/lib.js`, 'same');
    commit(repo, 'one');
    git(repo, 'branch', 'old');
    write(`${repo}/app.js`, 'v2');
    commit(repo, 'two');
    git(repo, 'checkout', '-q', 'old'); // the main checkout sits on the older commit
    write(`${repo}/node_modules/react/index.js`, 'react');
    write(`${repo}/dist/out.js`, 'built');
    write(`${repo}/.turbo/cache/x.tar.zst`, 'cache');
    write(`${repo}/scratch.txt`, 'untracked junk');
    write(`${repo}/lib.js`, 'edited in main, not committed');
  });

  test('a worktree is a clone of the main checkout, checked out at its target', () => {
    const wt = add('wt');
    expect(files(wt)).toEqual(
      new Set([
        '.gitignore',
        'app.js',
        'lib.js',
        'package.json',
        'bun.lock',
        'apps/web/package.json',
        'node_modules/react/index.js',
        'dist/out.js',
      ]),
    );
    expect(read(join(wt, 'app.js'))).toBe('v2'); // the target's, not the main checkout's
    expect(read(join(wt, 'lib.js'))).toBe('same'); // the main checkout's edit stays there
    expect(git(wt, 'status', '--porcelain')).toBe('');
    expect(later).toEqual([repo]); // its packages are kept afterwards
    git(repo, 'worktree', 'remove', wt); // an ordinary worktree: plain git removes it
    expect(existsSync(wt)).toBe(false);
  });

  test("a finished install is kept for its lockfile, and a worktree of it gets that, not the main checkout's", () => {
    git(repo, 'checkout', '-q', '-f', 'main');
    const first = add('first');
    git(first, 'checkout', '-q', '-b', 'deps');
    write(join(first, 'bun.lock'), 'two');
    commit(first, 'new lockfile');
    install(first, 'vue');
    expect(main(['keep', join(first, 'apps')], opts())).toBe(0); // from any folder of the checkout
    git(repo, 'checkout', '-q', '-f', 'old');

    errors = [];
    const next = add('next', 'deps');
    expect(existsSync(join(next, 'node_modules/vue/index.js'))).toBe(true);
    expect(errors.join('')).toContain('no install needed');
    expect(later).toEqual([repo]); // only the first one had the main checkout's to clone

    rmSync(join(next, 'node_modules'), { recursive: true }); // what one worktree does stays there
    expect(existsSync(join(add('after', 'deps'), 'node_modules/vue/index.js'))).toBe(true);
    expect(existsSync(join(first, 'node_modules/vue/index.js'))).toBe(true);

    errors = [];
    const other = add('other', 'main'); // no copy for its lockfile: the newest one, so its install has little to do
    expect(existsSync(join(other, 'node_modules/vue/index.js'))).toBe(true);
    expect(errors.join('')).not.toContain('no install needed');
    expect(errors.join('')).toContain('these packages are of another lockfile; run the install now');
  });

  test("the main checkout's packages are said to need an install unless they are the commit's", () => {
    add('same'); // the target's lockfile is the main checkout's, installed there
    expect(errors.join('')).not.toContain('run the install now');
    write(`${repo}/bun.lock`, 'edited');
    errors = [];
    add('edited');
    expect(errors.join('')).toContain("these packages are the main checkout's and may not match");
  });

  test('the newest few copies stay, and one being made is left alone', () => {
    git(repo, 'checkout', '-q', '-f', 'main');
    const wt = add('wt');
    install(wt, 'a');
    for (let n = 0; n <= KEPT_MOST; n++) {
      write(join(wt, 'bun.lock'), `lock ${n}`);
      commit(wt, `lock ${n}`);
      expect(main(['keep', wt], opts())).toBe(0);
    }
    expect(readdirSync(kept())).toHaveLength(KEPT_MOST);
    mkdirSync(join(kept(), 'making'));
    write(join(wt, 'bun.lock'), 'later');
    commit(wt, 'later');
    expect(main(['keep', wt], opts())).toBe(0);
    expect(readdirSync(kept())).toHaveLength(KEPT_MOST + 1);
    expect(readdirSync(join(kept(), 'making'))).toEqual([]);
  });

  test('nothing is kept for a changed lockfile, a missing install or packages older than the lockfile', () => {
    const none = () => (existsSync(kept()) ? readdirSync(kept()) : []);
    write(`${repo}/bun.lock`, 'edited');
    expect(main(['keep', repo], opts())).toBe(0);
    expect(none()).toEqual([]);
    git(repo, 'checkout', '-q', '-f', 'main');
    write(`${repo}/api/bun.lock`, 'of its own');
    write(`${repo}/api/package.json`, '{}');
    commit(repo, 'a second project, not installed');
    expect(main(['keep', repo], opts())).toBe(0);
    expect(none()).toEqual([]);
    git(repo, 'rm', '-qr', 'api');
    commit(repo, 'without it');
    const soon = new Date(Date.now() + 600_000);
    utimesSync(join(repo, 'bun.lock'), soon, soon); // pulled, not installed
    expect(main(['found', repo], opts())).toBe(0);
    expect(none()).toEqual([]);
    expect(main(['keep', repo], { ...opts(), subvolume: ['false'] })).toBe(0); // a disk without subvolumes
    expect(none()).toEqual([]);
  });

  test("workspaces' packages come too, with their links into the new worktree", () => {
    git(repo, 'checkout', '-q', '-f', 'main');
    write(`${repo}/packages/ui/package.json`, '{}');
    commit(repo, 'ui');
    mkdirSync(`${repo}/apps/web/node_modules/@acme`, { recursive: true });
    symlinkSync(join(repo, 'packages/ui'), `${repo}/apps/web/node_modules/@acme/ui`); // absolute
    symlinkSync('../packages/ui', `${repo}/node_modules/ui`);
    expect(main(['keep', repo], opts())).toBe(0);
    const wt = add('wt');
    for (const link of ['apps/web/node_modules/@acme/ui', 'node_modules/ui']) {
      expect(readlinkSync(join(wt, link)).startsWith('/'), link).toBe(false);
      expect(realpathSync(join(wt, link)), link).toBe(realpathSync(join(wt, 'packages/ui')));
    }
  });

  test('packages that link into another checkout are not kept', () => {
    git(repo, 'checkout', '-q', '-f', 'main');
    const wt = add('wt');
    install(wt, 'a');
    symlinkSync(join(repo, 'apps/web'), join(wt, 'node_modules/web'));
    expect(main(['keep', wt], opts())).toBe(0);
    expect(readdirSync(kept())).toEqual([]);
  });

  test('a worktree someone else fills is left empty, and gets its packages when they are done', () => {
    git(repo, 'checkout', '-q', '-f', 'main');
    expect(main(['keep', repo], opts())).toBe(0);
    const wt = join(tmp, 'wt');
    expect(main(['add', '--no-checkout', wt, 'main'], opts())).not.toBe(0); // main is checked out there
    expect(main(['add', '--no-checkout', '--detach', wt, 'main'], opts())).toBe(0);
    expect(files(wt)).toEqual(new Set());
    git(wt, 'reset', '-q', '--hard');
    expect(main(['fill'], { ...opts(), cwd: wt })).toBe(0);
    expect(existsSync(join(wt, 'node_modules/react/index.js'))).toBe(true);
  });

  test("the hook git runs after a checkout runs, with the caller's git config", () => {
    write(`${repo}/.git/hooks/post-checkout`, '#!/bin/sh\necho "$3" > ran\n');
    chmodSync(`${repo}/.git/hooks/post-checkout`, 0o755);
    expect(read(join(add('wt'), 'ran'))).toBe('1\n');
  });

  test('a disk that cannot clone gets a plain worktree', () => {
    const wt = join(tmp, 'wt');
    expect(main(['add', '-b', 'topic', wt, 'main'], opts(['false']))).toBe(0);
    expect(files(wt)).toEqual(
      new Set(['.gitignore', 'app.js', 'lib.js', 'package.json', 'bun.lock', 'apps/web/package.json']),
    );
    expect(read(join(wt, 'app.js'))).toBe('v2');
    expect(git(wt, 'status', '--porcelain')).toBe('');
    expect(errors.join('')).toContain('a plain checkout instead');
  });

  test("a failing add is git's own answer", () => {
    expect(main(['add', join(tmp, 'wt'), 'no-such-branch'], opts())).not.toBe(0);
  });
});

test('what a commit installs: its lockfiles, patches and package manager config', () => {
  const tree = (...paths: string[]) => paths.map((path) => `100644 blob ${path.length}\t${path}\0`).join('');
  const base = ['bun.lock', 'package.json', 'apps/web/package.json', 'bunfig.toml', 'patches/a.patch'];
  const deps = dependencies(tree(...base, 'src/index.ts'));
  expect(deps?.inputs).toEqual(['bun.lock', 'bunfig.toml', 'patches/a.patch']);
  expect(deps?.dirs).toEqual(['apps/web/node_modules', 'node_modules']);
  expect(dependencies(tree(...base, 'other.ts'))?.key).toBe(deps?.key ?? '');
  expect(dependencies(tree(...base, 'patches/b.patch'))?.key).not.toBe(deps?.key);
  expect(dependencies(tree('package.json'))).toBeUndefined(); // no lockfile
});

test('anything else is a usage error', () => {
  expect(main(['list'], { ...opts([]), cwd: '.' })).toBe(2);
  expect(errors.join('')).toContain('usage');
});

describe('the git shim', () => {
  function runShim(args: string[]): string {
    const fake = join(tmp, 'fake');
    writeFileSync(fake, '#!/bin/sh\necho "$(basename "$0") $PWD $GIT_CONFIG_KEY_0=$GIT_CONFIG_VALUE_0 $*"\n');
    chmodSync(fake, 0o755);
    const p = Bun.spawnSync(['bash', join(IMAGE, 'agent-git'), ...args], {
      env: { ...process.env, AGENT_GIT_WORKTREE: fake, AGENT_REAL_GIT: fake },
    });
    return p.stdout.toString().trim();
  }

  test('only worktree add goes to the cloner, past -C and -c', () => {
    expect(runShim(['-C', repo, 'worktree', 'add', 'x', 'main'])).toBe(`fake ${repo} = add x main`);
    expect(runShim(['-C', repo, '-c', 'checkout.workers=4', 'worktree', 'add', '--', 'x'])).toBe(
      `fake ${repo} checkout.workers=4 add -- x`,
    );
    expect(runShim(['worktree', 'remove', 'x']).endsWith('= worktree remove x')).toBe(true); // plain git
    expect(runShim(['-c', 'a.b=c', 'status']).endsWith('= -c a.b=c status')).toBe(true);
  });

  test('a post-checkout hook run by hand first gets the worktree its packages', () => {
    const [first, second] = runShim(['-C', repo, 'hook', 'run', '--ignore-missing', 'post-checkout']).split('\n');
    expect(first).toBe(`fake ${repo} = fill`);
    expect(second?.endsWith(`= -C ${repo} hook run --ignore-missing post-checkout`)).toBe(true);
  });
});
