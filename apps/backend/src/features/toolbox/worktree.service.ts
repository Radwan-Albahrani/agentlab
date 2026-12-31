// `git worktree add`, cloned: on a disk with reflinks (btrfs; agentctl formats agent disks so), the new worktree is a
// copy-on-write clone of the repository's main checkout (its build output too), so it costs only the files it changes.
// It takes that checkout's index too, so git need not read the files again, drops the files the main checkout has that
// git neither tracks nor ignores, and checks out the target, writing only what differs. Where cloning can't work it is a plain worktree:
// this only ever saves space, it never fails a command that would have worked. The git shim (agent-git) sends
// `git worktree add` here; `git worktree remove` needs nothing special.
// Packages belong to what a commit installs, not to the main checkout: the repository keeps a copy of them for each
// set of lockfiles, patches and package manager config, made after an install finishes in any checkout (`keep`), and a
// worktree gets the one for its commit as a btrfs snapshot at once, or else the newest so its install has little to do.
// Snapshots, not links: an install or a delete in one worktree never reaches another.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { mkdir, rename, rm, symlink, writeFile } from '@agentlab/platform/files/fs';
import { writeErr } from '@agentlab/platform/io/stdio';
import { HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { readSettings, SETTINGS } from '@/features/agent-settings/index.ts';
import { ToolboxBaseService } from './base.service.ts';
import { ToolboxFailed } from './errors.ts';
import { NOT_MAIN } from './utils/base.ts';
import {
  dependencies,
  INSTALLED,
  installs,
  isRoot,
  KEPT,
  KEPT_MOST,
  MADE_BY,
  SKIP,
  worktreePaths,
  type Deps,
  type Done,
  type Options,
} from './utils/worktree.ts';

// Behind everything else on the CPU and the disk.
const IDLE = ['nice', '-n', '19', 'ionice', '-c', '3'];

const defaults = (): Options => ({
  git: process.env['AGENT_REAL_GIT'] || '/usr/local/bin/git',
  clone: ['cp', '-a', '--reflink=always'],
  subvolume: ['btrfs', '-q', 'subvolume', 'create'],
  snapshot: ['btrfs', '-q', 'subvolume', 'snapshot'],
  keepLater: (checkout) =>
    Effect.sync(() => {
      Bun.spawn([...IDLE, ...process.argv.slice(0, 2), 'found', checkout], {
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
      }).unref();
    }),
  refreshLater: (path) =>
    Effect.sync(() => {
      Bun.spawn([...IDLE, process.env['AGENT_REAL_GIT'] || '/usr/local/bin/git', '-C', path, 'status', '--porcelain'], {
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
      }).unref();
    }),
  cwd: process.cwd(),
  err: writeErr,
  proc: '/proc',
  // AGENT_GIT_SHELL: what the RTK wrapper leaves of AGENT_TOOL_SHELL (image/rtk-shims/rtk-shim)
  agent: process.env['AGENT_TOOL_SHELL'] === '1' || process.env['AGENT_GIT_SHELL'] === '1',
  fetchMs: 5000,
  quietMs: 24 * HOUR_MS,
  protect: readSettings(join(homedir(), SETTINGS))['protect_main'] !== false,
  chat: process.env['T3CODE_THREAD_ID'] ?? '',
});

// A kept copy's folder of packages: kept as `<copy>/<its place in the list>`.
interface Kept {
  dir: string;
  snapshot: boolean;
}

// Files copied with their times are what the index says, though the disk numbers them anew.
const COPIED = ['-c', 'core.checkStat=minimal', '-c', 'core.trustctime=false'];
const AT_ONCE = 1000; // paths in one copy command

const LIST = 'dirs.json';
const INSTALL = 'installed'; // the copy was made after an install, not just found beside the lockfile

const stat = (path: string) => statSync(path, { throwIfNoEntry: false });

// Whether every lockfile's packages are installed.
const installed = (checkout: string, deps: Deps): boolean =>
  deps.locks.every((lock) => stat(join(checkout, dirname(lock), 'node_modules'))?.isDirectory() === true);

// Another value once an install touched the checkout's packages.
const stampOf = (checkout: string, deps: Deps): string =>
  deps.dirs.flatMap((dir) => INSTALLED.map((name) => stat(join(checkout, dir, name))?.mtimeMs ?? '')).join(';');

// Whether the packages are no older than their lockfiles: a pull without an install leaves them older.
const fresh = (checkout: string, deps: Deps): boolean =>
  deps.locks.every((lock) => {
    const packages = join(checkout, dirname(lock), 'node_modules');
    const last = Math.max(...INSTALLED.map((name) => stat(join(packages, name))?.mtimeMs ?? 0));
    return last + MINUTE_MS >= (stat(join(checkout, lock))?.mtimeMs ?? 0); // an install writes its lockfile last
  });

const within = (path: string, folder: string): boolean => path === folder || path.startsWith(folder + sep);

export class ToolboxWorktreeService extends Context.Service<
  ToolboxWorktreeService,
  // the exit code of `add <git worktree add's arguments>`, `branch <name> <start>` (the branch T3 makes for one), `fill`
  // (the worktree here gets its packages; `fill install` before an install), `keep <folder an install finished in>`,
  // `found <checkout with packages>` or `follow <workspace>` (its main checkouts brought up to date)
  { readonly run: (argv: readonly string[]) => Effect.Effect<number> }
>()('agentlab/toolbox/ToolboxWorktreeService') {
  static make(options?: Options) {
    const opts = options ?? defaults();
    const bases = ToolboxBaseService.make(opts);
    const spawned = (cmd: string[], cwd?: string, quiet = true): Effect.Effect<Done> =>
      Effect.sync(() => {
        const p = Bun.spawnSync(cmd, {
          ...(cwd ? { cwd } : {}),
          stdout: quiet ? 'pipe' : 'inherit',
          stderr: quiet ? 'pipe' : 'inherit',
          stdin: 'ignore',
        });
        const code = p.success ? 0 : p.exitCode || 1; // killed by a signal: no exit code of its own
        return { code, stdout: p.stdout?.toString() ?? '', stderr: p.stderr?.toString() ?? '' };
      });

    const git = (...args: string[]): Effect.Effect<string, ToolboxFailed> =>
      Effect.gen(function* running() {
        const p = yield* spawned([opts.git, ...args]);
        if (p.code) {
          return yield* new ToolboxFailed({
            step: 'git',
            why: `git ${args.slice(0, 3).join(' ')}: ${p.stderr.trim().slice(-300)}`,
          });
        }
        return p.stdout.trim();
      });

    const cloning = (args: string[], cwd?: string) =>
      Effect.gen(function* copying() {
        const p = yield* spawned([...opts.clone, ...args], cwd);
        if (p.code) {
          return yield* new ToolboxFailed({
            step: 'clone',
            why: p.stderr.trim().slice(-200) || `${opts.clone.join(' ')} failed`,
          });
        }
      });

    const cloned = (from: string, to: string) => cloning([from, to]);

    const worktrees = (repo: string) => Effect.map(git('-C', repo, 'worktree', 'list', '--porcelain'), worktreePaths);

    const commonDir = (repo: string) => git('-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir');

    // The repository's main working tree.
    const mainCheckout = (repo: string) => Effect.map(commonDir(repo), dirname);

    const keptFolder = (repo: string) => Effect.map(commonDir(repo), (common) => join(common, KEPT));

    // What the checkout's commit installs.
    const depsOf = (checkout: string) =>
      git('-C', checkout, 'ls-tree', '-r', '-z', '--full-tree', 'HEAD').pipe(
        Effect.map(dependencies),
        Effect.orElseSucceed(() => undefined), // no commit yet
      );

    // The kept copies, the latest used first; one still being made or removed is not among them.
    const copies = (folder: string) => {
      if (!existsSync(folder)) return [];
      return readdirSync(folder)
        .filter((name) => name !== 'making' && !name.startsWith('.') && existsSync(join(folder, name, LIST)))
        .map((name) => ({ name, at: statSync(join(folder, name), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
        .toSorted((a, b) => b.at - a.at)
        .map(({ name }) => name);
    };

    const listed = (copy: string): Kept[] => {
      try {
        return JSON.parse(readFileSync(join(copy, LIST), 'utf8')) as Kept[];
      } catch {
        return []; // not a copy, or gone meanwhile
      }
    };

    const gone = (path: string) => rm(path, { recursive: true, force: true });

    // Whether the folder the packages go in is part of the worktree's commit.
    const has = (path: string, dir: string) => existsSync(join(path, dirname(dir)));

    // The kept copy into the worktree; false when it could not be, and then none of it stays.
    const place = (copy: string, path: string, deps: Deps | undefined): Effect.Effect<boolean> => {
      const list = listed(copy);
      const dirs = [...new Set([...(deps?.dirs ?? []), ...list.map((k) => k.dir)])];
      const clear = Effect.forEach(dirs, (dir) => gone(join(path, dir))); // whatever came with the main checkout's clone
      return Effect.gen(function* placing() {
        yield* clear;
        for (const [index, { dir, snapshot }] of list.entries()) {
          if (!has(path, dir)) continue;
          const [from, to] = [join(copy, String(index)), join(path, dir)];
          const p = yield* spawned([...(snapshot ? opts.snapshot : opts.clone), from, to]);
          if (p.code) {
            yield* clear;
            return false;
          }
        }
        return list.length > 0;
      }).pipe(Effect.orDie);
    };

    // Whether the checkout's lockfiles and package config are as its commit has them.
    const unchanged = (checkout: string, deps: Deps) =>
      git('-C', checkout, 'diff', '--quiet', 'HEAD', '--', ...deps.inputs).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );

    // The main checkout's own packages, cloned: how a repository without a kept copy starts.
    const fromMain = (main: string, path: string, wanted: Deps | undefined) =>
      Effect.gen(function* copying() {
        if (!existsSync(join(main, 'node_modules'))) return;
        const deps = yield* depsOf(main);
        const dirs = deps?.dirs ?? ['node_modules'];
        for (const dir of dirs) {
          if (!existsSync(join(main, dir)) || !has(path, dir)) continue;
          yield* gone(join(path, dir));
          yield* cloned(join(main, dir), join(path, dir)).pipe(
            Effect.onError(() => Effect.ignore(gone(join(path, dir)))),
          );
        }
        const match =
          deps?.key === wanted?.key &&
          deps !== undefined &&
          installed(main, deps) &&
          fresh(main, deps) &&
          (yield* unchanged(main, deps));
        if (wanted && !match) {
          opts.err(
            "agent-git-worktree: these packages are the main checkout's and may not match this commit's lockfile; " +
              'run the install now (it takes seconds)\n',
          );
        }
        yield* opts.keepLater(main);
      }).pipe(Effect.ignore); // no packages is what a plain worktree has

    // The worktree's packages: the kept copy for its commit, else the latest used one, else the main checkout's.
    const give = (main: string, path: string) =>
      Effect.gen(function* giving() {
        const deps = yield* depsOf(path);
        const folder = yield* keptFolder(main);
        const all = copies(folder);
        const exact = deps !== undefined && all.includes(deps.key);
        const name = exact ? deps.key : all[0];
        if (name !== undefined && (yield* place(join(folder, name), path, deps))) {
          yield* Effect.ignore(
            Effect.try(() => {
              utimesSync(join(folder, name), new Date(), new Date());
            }),
          );
          if (exact) opts.err("agent-git-worktree: this commit's packages are in place; no install needed\n");
          else if (deps) {
            opts.err(
              'agent-git-worktree: these packages are of another lockfile; run the install now (it takes seconds)\n',
            );
          }
          return;
        }
        yield* fromMain(main, path, deps);
      });

    // The older copies and whatever a stopped removal left behind go.
    const prune = (folder: string) =>
      Effect.gen(function* pruning() {
        const stay = new Set(['making', ...copies(folder).slice(0, KEPT_MOST)]);
        for (const name of readdirSync(folder).filter((n) => !stay.has(n))) {
          const dead = name.startsWith('.') ? name : `.gone-${name}-${process.pid}`;
          if (dead !== name) yield* rename(join(folder, name), join(folder, dead)); // never seen half removed
          yield* gone(join(folder, dead));
        }
      });

    // The links of a folder of packages: its own, its scopes', its commands' and the hoisted ones of bun and pnpm.
    const links = (folder: string): string[] => {
      const out: string[] = [];
      const scan = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isSymbolicLink()) out.push(path);
          else if (entry.isDirectory() && (entry.name.startsWith('@') || entry.name === '.bin')) scan(path);
        }
      };
      scan(folder);
      for (const hoisted of ['.bun/node_modules', '.pnpm/node_modules']) {
        const dir = join(folder, hoisted);
        if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) scan(dir);
      }
      return out;
    };

    // Makes the links in `copy` (a copy of the checkout's `dir`) that point into that checkout relative, so they point
    // into whichever worktree gets the copy. False when one points into another checkout of the repository.
    const relink = (copy: string, checkout: string, dir: string, checkouts: Iterable<string>) =>
      Effect.gen(function* relinking() {
        const all = [checkout, ...[...checkouts].filter((other) => other !== checkout)];
        for (const link of links(copy)) {
          const original = join(checkout, dir, relative(copy, link));
          const to = readlinkSync(link);
          const target = resolve(dirname(original), to);
          // a worktree may sit inside the main checkout, or the other way round: the closer one holds the target
          const holder = all.filter((c) => within(target, c)).toSorted((a, b) => b.length - a.length)[0];
          if (holder !== undefined && holder !== checkout) return false;
          if (holder === checkout && to.startsWith('/')) {
            yield* rm(link);
            yield* symlink(relative(dirname(original), target), link);
          }
        }
        return true;
      });

    // The checkout's packages copied into `making`; false when they can't be kept.
    const copy = (checkout: string, making: string, deps: Deps) =>
      Effect.gen(function* copying() {
        const checkouts = yield* worktrees(checkout);
        const list: Kept[] = [];
        for (const dir of deps.dirs) {
          const from = join(checkout, dir);
          if (!statSync(from, { throwIfNoEntry: false })?.isDirectory()) continue;
          const to = join(making, String(list.length));
          const snapshot = isRoot(deps, dir);
          if (snapshot) {
            if ((yield* spawned([...opts.subvolume, to])).code) return false;
            yield* cloned(`${from}/.`, to);
          } else yield* cloned(from, to);
          if (!(yield* relink(to, checkout, dir, checkouts))) return false;
          list.push({ dir, snapshot });
        }
        yield* writeFile(join(making, LIST), JSON.stringify(list));
        return true;
      });

    // Keeps the packages of the checkout `folder` is in for later worktrees, when they are a whole install of what its
    // commit says. `after`: an install just finished there; otherwise they are only taken when no older than the
    // lockfile. One at a time in a repository; on a disk without subvolumes nothing is kept.
    const keep = (folder: string, after: boolean) =>
      Effect.gen(function* keeping() {
        const checkout = yield* git('-C', folder, 'rev-parse', '--show-toplevel');
        const deps = yield* depsOf(checkout);
        if (!deps || !installed(checkout, deps) || (!after && !fresh(checkout, deps))) return;
        if (!(yield* unchanged(checkout, deps))) return;
        const kept = yield* keptFolder(checkout);
        const target = join(kept, deps.key);
        const current = () => listed(target).length > 0 && (!after || existsSync(join(target, INSTALL)));
        if (current()) return;
        const making = join(kept, 'making');
        yield* mkdir(kept, { recursive: true });
        const since = statSync(making, { throwIfNoEntry: false })?.mtimeMs;
        if (since !== undefined && Date.now() - since > HOUR_MS) yield* gone(making);
        const mine = yield* Effect.try(() => {
          mkdirSync(making); // whoever makes this folder is the one
        }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (!mine) return;
        yield* Effect.gen(function* copying() {
          const stamp = stampOf(checkout, deps);
          if (!(yield* copy(checkout, making, deps))) return;
          if (stampOf(checkout, deps) !== stamp || !(yield* unchanged(checkout, deps))) return; // an install ran meanwhile
          if (after) yield* writeFile(join(making, INSTALL), '');
          if (existsSync(target)) yield* rename(target, join(kept, `.gone-${deps.key}-${process.pid}`));
          yield* rename(making, target);
          yield* prune(kept);
        }).pipe(Effect.ensuring(Effect.ignore(gone(making))));
      }).pipe(
        Effect.ignore, // not a repository, or a disk that can't: the next worktree installs as ever
        Effect.as(0),
      );

    // The main checkout's paths to copy: whole folders, but those that hold packages `give` puts in place entry by entry.
    const sources = (main: string, packages: readonly string[]): string[] => {
      const skip = new Set(['node_modules', ...packages]);
      const open = new Set<string>();
      for (const dir of skip) for (let up = dirname(dir); up !== '.'; up = dirname(up)) open.add(up);
      const paths = (folder: string): string[] =>
        readdirSync(join(main, folder), { withFileTypes: true }).flatMap((entry) => {
          const path = join(folder, entry.name);
          if (skip.has(path) || SKIP.has(path)) return [];
          return open.has(path) && entry.isDirectory() ? paths(path) : [path];
        });
      return paths('').toSorted();
    };

    const indexOf = (checkout: string) =>
      git('-C', checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'index');

    // The main checkout's index for its clone, so git need not read every file again. One with entries git was told not
    // to look at (assume-unchanged, sparse) would hide what differs there: then git reads the files.
    const index = (main: string, path: string) =>
      Effect.gen(function* indexing() {
        const entries = yield* git('-C', main, 'ls-files', '-v', '-z');
        if (entries.split('\0').some((entry) => /^[a-zS]/.test(entry))) {
          yield* git('-C', path, 'read-tree', yield* git('-C', main, 'rev-parse', 'HEAD'));
          yield* git('-C', path, 'update-index', '-q', '--refresh');
          return;
        }
        const p = yield* spawned(['cp', '-p', yield* indexOf(main), yield* indexOf(path)]);
        if (p.code) return yield* new ToolboxFailed({ step: 'clone', why: p.stderr.trim().slice(-200) });
      });

    // The main checkout's files but its packages into the new worktree (which holds only its .git link), as clones; on
    // any failure the worktree is left as git made it.
    const clone = (main: string, path: string): Effect.Effect<void, ToolboxFailed> =>
      Effect.gen(function* copying() {
        const paths = sources(main, (yield* depsOf(main))?.dirs ?? []);
        for (let n = 0; n < paths.length; n += AT_ONCE) {
          yield* cloning(['--parents', '-t', path, '--', ...paths.slice(n, n + AT_ONCE)], main);
        }
        yield* index(main, path);
        yield* git(...COPIED, '-C', path, 'clean', '-fdq'); // files the main checkout had that git neither tracks nor ignores
      }).pipe(
        Effect.onError(() =>
          Effect.sync(() => readdirSync(path).filter((name) => name !== '.git')).pipe(
            Effect.flatMap(Effect.forEach((name) => Effect.ignore(gone(join(path, name))))),
            Effect.andThen(Effect.ignore(git('-C', path, 'read-tree', '--empty'))),
          ),
        ),
      );

    // `git worktree add args`: made with --no-checkout, cloned when it can be, then checked out, with the hook git runs
    // after its own checkout. Whoever asks for --no-checkout fills the worktree themselves (T3, from its own cache), so
    // that one is git's alone.
    const add = (given: readonly string[]) =>
      Effect.gen(function* adding() {
        const repo = opts.cwd;
        const args = yield* bases.addArgs(given);
        const real = (extra: string[]) => spawned([opts.git, 'worktree', 'add', ...extra, ...args], repo, false);
        const theirs = args.includes('--no-checkout');
        const before = yield* worktrees(repo);
        const made = yield* real(theirs ? [] : ['--no-checkout']);
        if (made.code) return made.code;
        const added = [...(yield* worktrees(repo))].filter((w) => !before.has(w)).toSorted();
        const path = added[0];
        if (added.length !== 1 || path === undefined) return 0;
        if (opts.agent && opts.chat) {
          const gitdir = yield* git('-C', path, 'rev-parse', '--absolute-git-dir');
          yield* Effect.ignore(writeFile(join(gitdir, MADE_BY), opts.chat));
        }
        if (theirs) return 0;
        const main = yield* mainCheckout(repo);
        const whole =
          realpathSync(main) !== realpathSync(path) &&
          (yield* clone(main, path).pipe(
            Effect.as(true),
            Effect.catchTag('ToolboxFailed', (error) =>
              Effect.sync(() => {
                opts.err(`agent-git-worktree: a plain checkout instead of a clone (${error.why})\n`);
                return false;
              }),
            ),
          ));
        const reset = yield* spawned(
          [opts.git, ...(whole ? COPIED : []), '-C', path, 'reset', '-q', '--hard', 'HEAD'],
          undefined,
          false,
        );
        if (reset.code) return reset.code;
        if (whole) {
          yield* give(main, path);
          yield* opts.refreshLater(path);
        }
        const head = yield* git('-C', path, 'rev-parse', 'HEAD');
        const none = '0'.repeat(head.length);
        const hook = ['hook', 'run', '--ignore-missing', 'post-checkout', '--', none, head, '1'];
        const filled = ['-c', 'hook.agentlab-packages.enabled=false']; // the image's hook: the packages were just given
        return (yield* spawned([opts.git, ...filled, ...hook], path, false)).code;
      }).pipe(Effect.catchTag('ToolboxFailed', (error) => Effect.die(error))); // git itself could not be asked: a crash, as before

    // Whether this folder of packages holds one: an entry not starting with a dot. A link or a file counts as holding one.
    const packaged = (folder: string): boolean => {
      const found = lstatSync(folder, { throwIfNoEntry: false });
      if (!found) return false;
      return !found.isDirectory() || readdirSync(folder).some((name) => !name.startsWith('.'));
    };

    // Whether a process other than this one and its caller installs in this folder or below; true too when the
    // processes can't be read.
    const installing = (folder: string): boolean => {
      const own = new Set([`${process.pid}`, `${process.ppid}`]);
      let pids: string[];
      try {
        pids = readdirSync(opts.proc).filter((name) => /^\d+$/.test(name) && !own.has(name));
      } catch {
        return true;
      }
      return pids.some((pid) => {
        try {
          const cmdline = readFileSync(join(opts.proc, pid, 'cmdline'), 'utf8');
          return installs(cmdline) && within(readlinkSync(join(opts.proc, pid, 'cwd')), folder);
        } catch {
          return false; // gone meanwhile, or not the agent's
        }
      });
    };

    // Whether what `give` would put in place holds a package in one of these folders.
    const offers = (main: string, path: string, deps: Deps | undefined, roots: string[]) =>
      Effect.gen(function* looking() {
        const folder = yield* keptFolder(main);
        const all = copies(folder);
        const name = deps && all.includes(deps.key) ? deps.key : all[0];
        if (name === undefined) return roots.some((dir) => packaged(join(main, dir)));
        const copy = join(folder, name);
        return listed(copy).some(
          (k, index) => roots.includes(k.dir) && has(path, k.dir) && packaged(join(copy, `${index}`)),
        );
      });

    // Before an install: a worktree without a single package beside its lockfiles (an install that stopped leaves only
    // dot entries) gets them, unless another install is at work there. A folder of dot entries alone stays when what
    // it would get holds no package either: that is how some installs end.
    const refill = (path: string) =>
      Effect.gen(function* refilling() {
        const deps = yield* depsOf(path);
        const roots = deps ? deps.dirs.filter((dir) => isRoot(deps, dir)) : ['node_modules'];
        if (roots.some((dir) => packaged(join(path, dir)))) return;
        const main = yield* mainCheckout(path);
        const bare = roots.some((dir) => existsSync(join(path, dir)));
        if (bare && !(yield* offers(main, path, deps, roots))) return;
        if (installing(path)) return;
        yield* give(main, path);
      });

    // The linked worktree here gets its packages unless it has some. Not a main checkout or a submodule.
    const fill = (beforeInstall: boolean) =>
      Effect.gen(function* filling() {
        const path = yield* git('-C', opts.cwd, 'rev-parse', '--show-toplevel');
        const own = yield* git('-C', path, 'rev-parse', '--path-format=absolute', '--git-dir');
        if (own === (yield* commonDir(path))) return;
        if (beforeInstall) yield* refill(path);
        else if (!existsSync(join(path, 'node_modules'))) yield* give(yield* mainCheckout(path), path);
      }).pipe(Effect.ignore, Effect.as(0));

    // `git branch --no-track -- name start`: how T3 makes the branch of a worktree, before it adds the worktree.
    const branch = (name: string, start: string) =>
      Effect.gen(function* branching() {
        const base = yield* bases.startOf(start);
        return (yield* spawned([opts.git, 'branch', '--no-track', '--', name, base], opts.cwd, false)).code;
      });

    // The workspace's main checkouts, its own folders' and one level below (/workspace/companions/<name>).
    const checkouts = (folder: string, depth: number): string[] =>
      readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
        if (!entry.isDirectory() || NOT_MAIN.test(entry.name) || entry.name.startsWith('.')) return [];
        const path = join(folder, entry.name);
        if (lstatSync(join(path, '.git'), { throwIfNoEntry: false })?.isDirectory()) return [path];
        return depth > 0 ? checkouts(path, depth - 1) : [];
      });

    // Every main checkout of the workspace brought up to its origin's default branch.
    const follow = (workspace: string) =>
      Effect.gen(function* following() {
        if (!opts.protect) return 0;
        for (const cwd of yield* Effect.sync(() => checkouts(workspace, 1))) {
          yield* ToolboxBaseService.make({ ...opts, cwd }).follow;
        }
        return 0;
      });

    const run = (argv: readonly string[]) =>
      Effect.suspend(() => {
        const [command, folder, start] = argv;
        if (command === 'add') return add(argv.slice(1));
        if (command === 'branch' && folder && start) return branch(folder, start);
        if (command === 'follow' && folder) return follow(folder);
        if (command === 'fill') return fill(folder === 'install');
        if ((command === 'keep' || command === 'found') && folder) return keep(folder, command === 'keep');
        opts.err('usage: agent-git-worktree add <git worktree add arguments>\n');
        return Effect.succeed(2);
      });

    return Effect.succeed({ run });
  }

  static layer(options?: Options): Layer.Layer<ToolboxWorktreeService> {
    return Layer.effect(
      ToolboxWorktreeService,
      Effect.suspend(() => ToolboxWorktreeService.make(options)),
    );
  }
}
