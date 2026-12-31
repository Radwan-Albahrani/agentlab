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
let refreshed: string[] = [];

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
  refreshLater: (path) => Effect.sync(() => void refreshed.push(path)),
  keepLater: (checkout) => Effect.sync(() => void later.push(checkout)),
  cwd: repo,
  err: (t) => errors.push(t),
  proc: join(tmp, 'proc'), // no processes but what a test writes
  agent: false,
  chat: '',
  protect: true,
  quietMs: 0,
  fetchMs: 5000,
});

// A process as /proc shows it.
const running = (pid: number, cwd: string, ...words: string[]) => {
  write(join(tmp, 'proc', `${pid}`, 'cmdline'), `${words.join('\0')}\0`);
  symlinkSync(cwd, join(tmp, 'proc', `${pid}`, 'cwd'));
};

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
  refreshed = [];
  mkdirSync(repo);
  mkdirSync(join(tmp, 'proc'));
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

  test("the clone comes with the main checkout's index, and an edit there stays there", () => {
    write(`${repo}/lib.js`, 'emas'); // the same size, in the same second
    const wt = add('wt');
    expect(read(join(wt, 'lib.js'))).toBe('same');
    expect(refreshed).toEqual([wt]);
    git(repo, 'update-index', '--assume-unchanged', 'lib.js'); // git no longer says it differs
    const other = add('other');
    expect(read(join(other, 'lib.js'))).toBe('same');
    expect(git(other, 'status', '--porcelain')).toBe('');
  });

  test("a workspace's packages are not cloned where the kept ones go, and the rest of its folder is", () => {
    git(repo, 'checkout', '-q', '-f', 'main');
    expect(main(['keep', repo], opts())).toBe(0);
    write(`${repo}/apps/web/node_modules/late/index.js`, 'installed after that');
    write(`${repo}/apps/web/dist/out.js`, 'built');
    const cp = join(tmp, 'cp');
    writeFileSync(cp, `#!/bin/sh\necho "$@" >> ${tmp}/copied\nexec cp -a "$@"\n`);
    chmodSync(cp, 0o755);
    const wt = add('wt', 'main', opts([cp]));
    expect(files(join(wt, 'apps'))).toEqual(new Set(['web/package.json', 'web/dist/out.js']));
    expect(read(join(tmp, 'copied'))).not.toContain('node_modules');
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

  test('fill says what add says of the packages it gives', () => {
    git(repo, 'checkout', '-q', '-f', 'main');
    expect(main(['keep', repo], opts())).toBe(0);
    const emptied = (ref: string, name: string) => {
      const wt = join(tmp, name);
      git(repo, 'worktree', 'add', '-q', '--detach', wt, ref);
      errors = [];
      expect(main(['fill'], { ...opts(), cwd: wt })).toBe(0);
      return errors.join('');
    };
    expect(emptied('main', 'same')).toContain("this commit's packages are in place; no install needed");
    git(repo, 'checkout', '-q', '-b', 'deps');
    write(`${repo}/bun.lock`, 'two');
    commit(repo, 'new lockfile');
    expect(emptied('deps', 'other')).toContain('these packages are of another lockfile; run the install now');
    rmSync(kept(), { recursive: true });
    git(repo, 'checkout', '-q', 'main'); // whose installed packages are not the new lockfile's
    expect(emptied('deps', 'none')).toContain("these packages are the main checkout's and may not match");
  });

  describe('before an install', () => {
    // A worktree of main with only what `left` names in its node_modules.
    const worktree = (...left: string[]) => {
      const wt = join(tmp, 'wt');
      git(repo, 'worktree', 'add', '-q', '--detach', wt, 'main');
      for (const name of left) write(join(wt, 'node_modules', name, 'x'), 'x');
      return wt;
    };
    const fillIn = (cwd: string, ...args: string[]) => {
      expect(main(['fill', ...args], { ...opts(), cwd })).toBe(0);
    };
    const filled = (wt: string) => existsSync(join(wt, 'node_modules/react/index.js'));
    beforeEach(() => {
      git(repo, 'checkout', '-q', '-f', 'main');
    });

    test('a node_modules without a single package is missing, for this fill only', () => {
      expect(main(['keep', repo], opts())).toBe(0);
      const wt = worktree('.bun', '.cache');
      fillIn(wt);
      expect(filled(wt)).toBe(false); // the hook's fill
      fillIn(wt, 'install');
      expect(filled(wt)).toBe(true);
      rmSync(join(wt, 'node_modules'), { recursive: true });
      mkdirSync(join(wt, 'node_modules')); // nothing in it
      fillIn(wt, 'install');
      expect(filled(wt)).toBe(true);
    });

    test('one with a package stays as it is', () => {
      expect(main(['keep', repo], opts())).toBe(0);
      const wt = worktree('.bun', 'vue');
      fillIn(wt, 'install');
      expect(filled(wt)).toBe(false);
    });

    // no dependencies, or a layout that links none at the root (bun's isolated, pnpm's in a workspace's root)
    test('one of dot entries stays when the kept copy holds no package either', () => {
      rmSync(join(repo, 'node_modules'), { recursive: true });
      write(join(repo, 'node_modules/.pnpm/react/index.js'), 'react');
      expect(main(['keep', repo], opts())).toBe(0);
      const wt = worktree('.mine');
      errors = [];
      fillIn(wt, 'install');
      expect(existsSync(join(wt, 'node_modules/.mine'))).toBe(true);
      expect(errors).toEqual([]);
    });

    test('one another install writes into is left alone', () => {
      expect(main(['keep', repo], opts())).toBe(0);
      const wt = realpathSync(worktree('.bun'));
      running(11, wt, 'bun', 'run', 'dev'); // at work there, installing nothing
      running(12, repo, 'bun', 'install'); // installing elsewhere
      running(13, join(wt, 'apps/web'), 'node', '/usr/lib/pnpm.cjs', 'add', 'zod');
      fillIn(wt, 'install');
      expect(filled(wt)).toBe(false);
      rmSync(join(tmp, 'proc', '13'), { recursive: true });
      for (const words of [
        ['npm install'],
        ['yarn'],
        ['/opt/bun', '/usr/local/bin/agent-throttle-run', 'bun', '/b/bun', 'ci'],
      ]) {
        running(14, wt, ...words);
        fillIn(wt, 'install');
        expect(filled(wt), words.join(' ')).toBe(false);
        rmSync(join(tmp, 'proc', '14'), { recursive: true });
      }
      running(process.ppid, wt, 'bun', 'install'); // the caller's own command
      running(15, wt, '/bin/bash', '-c', 'cd . && bun install'); // the chat's shell only names one
      fillIn(wt, 'install');
      expect(filled(wt)).toBe(true);
    });

    test('a repository whose lockfile is in a folder is judged by that folder', () => {
      git(repo, 'rm', '-q', 'bun.lock');
      write(`${repo}/api/bun.lock`, 'one');
      write(`${repo}/api/package.json`, '{}');
      commit(repo, 'a project of its own');
      write(`${repo}/api/node_modules/zod/index.js`, 'zod');
      expect(main(['keep', repo], opts())).toBe(0);
      const wt = worktree();
      write(`${wt}/api/node_modules/mine/index.js`, 'x');
      fillIn(wt, 'install');
      expect(existsSync(`${wt}/api/node_modules/mine`)).toBe(true); // not refilled
    });
  });

  test('fill leaves a main checkout and a submodule alone', () => {
    git(repo, 'checkout', '-q', '-f', 'main');
    expect(main(['keep', repo], opts())).toBe(0);
    const clone = join(tmp, 'clone');
    git(tmp, 'clone', '-q', repo, clone);
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', clone, 'sub');
    for (const cwd of [clone, join(repo, 'sub')]) {
      expect(main(['fill'], { ...opts(), cwd })).toBe(0);
      expect(existsSync(join(cwd, 'node_modules')), cwd).toBe(false);
    }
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
    expect(runShim(['-C', repo, 'branch', '--no-track', '--', 't3/a', 'main'])).toBe(`fake ${repo} = branch t3/a main`);
    expect(runShim(['branch', '--', 'b', 'main']).endsWith('= branch -- b main')).toBe(true); // a person's new branch
    expect(runShim(['branch', '--no-track', 'b']).endsWith('= branch --no-track b')).toBe(true);
    expect(runShim(['worktree', 'remove', 'x']).endsWith('= worktree remove x')).toBe(true); // plain git
    expect(runShim(['-c', 'a.b=c', 'status']).endsWith('= -c a.b=c status')).toBe(true);
  });

  test("a hook run by hand is git's: its config hook gives the packages", () => {
    const out = runShim(['-C', repo, 'hook', 'run', '--ignore-missing', 'post-checkout']);
    expect(out.endsWith(`= -C ${repo} hook run --ignore-missing post-checkout`)).toBe(true);
    expect(out).not.toContain('fill');
  });
});

const GITCONFIG = join(IMAGE, 'gitconfig');
const NONE = '0'.repeat(40);

// A stand-in agent-git-worktree on PATH that logs where it was asked to fill, and ends as told.
function fakeFill(exit = 0): { env: Record<string, string>; fills: () => string[] } {
  const log = join(tmp, 'fills');
  write(
    join(tmp, 'bin', 'agent-git-worktree'),
    `#!/bin/sh\necho "$1 $(pwd -P) \${GIT_DIR:-}" >> ${log}\nexit ${exit}\n`,
  );
  chmodSync(join(tmp, 'bin', 'agent-git-worktree'), 0o755);
  return {
    env: { ...process.env, ...ENV, PATH: `${join(tmp, 'bin')}:${process.env['PATH'] ?? ''}` },
    fills: () => (existsSync(log) ? read(log).split('\n').filter(Boolean) : []),
  };
}

describe.skipIf(!GIT)("the image's post-checkout hook", () => {
  const command = () => git(tmp, 'config', '--file', GITCONFIG, '--get', 'hook.agentlab-packages.command').trim();
  // As git runs a hook's command: through the shell, with the hook's arguments after it.
  const hook = (cwd: string, previous: string, env: Record<string, string | undefined>) =>
    Bun.spawnSync(['/bin/sh', '-c', `${command()} "$@"`, 'hook', previous, 'b'.repeat(40), '1'], { cwd, env });

  test('fills only a new linked worktree without packages, and never fails or speaks', () => {
    const { env, fills } = fakeFill(1);
    const linked = join(tmp, 'linked');
    const checkout = join(tmp, 'checkout');
    const full = join(tmp, 'full');
    write(`${linked}/.git`, 'gitdir: x');
    mkdirSync(`${checkout}/.git`, { recursive: true });
    write(`${full}/.git`, 'gitdir: x');
    mkdirSync(`${full}/node_modules`);
    const runs = [
      hook(linked, 'a'.repeat(40), env),
      hook(checkout, NONE, env),
      hook(full, NONE, env),
      hook(linked, NONE, { ...env, PATH: '/nowhere' }),
    ];
    expect(fills()).toEqual([]);
    runs.push(hook(linked, NONE, { ...env, GIT_DIR: '/elsewhere' }));
    expect(fills()).toEqual([`fill ${realpathSync(linked)} `]); // without the hook's GIT_DIR
    expect(runs.map((p) => [p.exitCode, p.stdout.toString()])).toEqual(runs.map(() => [0, '']));
  });

  // Hooks from config came with git 2.54; the image's git has them.
  const version = GIT ? Bun.spawnSync([GIT, 'version']).stdout.toString() : '';
  const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(version)?.slice(1) ?? []).map(Number);

  test.skipIf(major < 2 || (major === 2 && minor < 54))(
    "covers any git's new worktree, T3's way too, beside the repository's hooks",
    () => {
      const { env, fills } = fakeFill(1);
      const at = (cwd: string, ...args: string[]) => {
        const p = Bun.spawnSync([GIT ?? 'git', ...args], {
          cwd,
          env: { ...env, GIT_CONFIG_SYSTEM: GITCONFIG },
          stderr: 'pipe',
        });
        expect(p.exitCode, p.stderr.toString()).toBe(0);
        return p.stderr.toString();
      };
      git(repo, 'init', '-q', '-b', 'main');
      write(`${repo}/a`, 'a');
      commit(repo, 'a');
      write(`${repo}/hooks/post-checkout`, '#!/bin/sh\necho repository-hook >&2\n');
      chmodSync(`${repo}/hooks/post-checkout`, 0o755);
      git(repo, 'config', 'core.hooksPath', join(repo, 'hooks'));

      expect(at(repo, 'worktree', 'add', '-q', '-b', 'one', join(tmp, 'one'))).toContain('repository-hook');
      const theirs = join(tmp, 'two');
      at(repo, 'worktree', 'add', '-q', '--no-checkout', '--detach', theirs);
      expect(fills()).toHaveLength(1);
      at(theirs, 'reset', '-q', '--hard');
      at(theirs, 'hook', 'run', '--ignore-missing', 'post-checkout', '--', NONE, 'b'.repeat(40), '1');
      at(repo, 'checkout', '-q', '-b', 'other'); // an ordinary checkout
      expect(fills()).toEqual(['one', 'two'].map((name) => `fill ${realpathSync(join(tmp, name))} `));
    },
  );
});

test('the image puts that config in place', () => {
  expect(read(join(IMAGE, 'Dockerfile'))).toContain('image/gitconfig /usr/local/etc/gitconfig');
  expect(read(GITCONFIG)).toContain('useRelativePaths = true');
});
