// `git worktree add`, cloned: on a disk with reflinks (btrfs; agentctl formats agent disks so), the new worktree is a
// copy-on-write clone of the repository's main checkout (its node_modules and build output too), so it costs only the
// files it changes. git then reads that checkout's commit into the index, drops the files the main checkout has that
// git neither tracks nor ignores, and checks out the target, writing only what differs. Where cloning can't work it
// is a plain worktree: this only ever saves space, it never fails a command that would have worked. The git shim
// (agent-git) sends `git worktree add` here; `git worktree remove` needs nothing special.
import { lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Options {
  git: string;
  clone: string[]; // the copy command; fails, rather than copying, where the disk can't clone
  cwd: string;
  err: (text: string) => void;
}

export function defaults(): Options {
  return {
    git: process.env['AGENT_REAL_GIT'] || '/usr/local/bin/git',
    clone: ['cp', '-a', '--reflink=always'],
    cwd: process.cwd(),
    err: (t) => process.stderr.write(t),
  };
}

const SKIP = new Set(['.git', '.turbo']); // git's own (the worktree has its link), and a build cache no worktree needs

class Failed extends Error {}

function run(cmd: string[], cwd?: string, quiet = true): { code: number; stdout: string; stderr: string } {
  const p = Bun.spawnSync(cmd, {
    ...(cwd ? { cwd } : {}),
    stdout: quiet ? 'pipe' : 'inherit',
    stderr: quiet ? 'pipe' : 'inherit',
    stdin: 'ignore',
  });
  return { code: p.exitCode, stdout: p.stdout?.toString() ?? '', stderr: p.stderr?.toString() ?? '' };
}

function git(opts: Options, ...args: string[]): string {
  const p = run([opts.git, ...args]);
  if (p.code) throw new Failed(`git ${args.slice(0, 3).join(' ')}: ${p.stderr.trim().slice(-300)}`);
  return p.stdout.trim();
}

function worktrees(opts: Options, repo: string): Set<string> {
  const out = git(opts, '-C', repo, 'worktree', 'list', '--porcelain');
  return new Set(
    out
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice('worktree '.length)),
  );
}

// The repository's main working tree: where its dependencies are installed.
function mainCheckout(opts: Options, repo: string): string {
  return dirname(git(opts, '-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
}

// The main checkout's files into the new worktree (which holds only its .git link), as clones; on any failure the
// worktree is left as git made it.
function clone(opts: Options, main: string, path: string): void {
  const copied: string[] = [];
  try {
    for (const name of readdirSync(main).toSorted()) {
      if (SKIP.has(name)) continue;
      const p = run([...opts.clone, `${main}/${name}`, `${path}/${name}`]);
      if (p.code) throw new Failed(p.stderr.trim().slice(-200) || `${opts.clone.join(' ')} failed`);
      copied.push(name);
    }
    git(opts, '-C', path, 'read-tree', git(opts, '-C', main, 'rev-parse', 'HEAD')); // what the clone holds
    git(opts, '-C', path, 'update-index', '-q', '--refresh');
    git(opts, '-C', path, 'clean', '-fdq'); // files the main checkout had that git neither tracks nor ignores
  } catch (error) {
    for (const name of copied) {
      const target = `${path}/${name}`;
      try {
        const stat = lstatSync(target);
        rmSync(target, { recursive: stat.isDirectory(), force: true });
      } catch {
        // already gone
      }
    }
    git(opts, '-C', path, 'read-tree', '--empty');
    throw error;
  }
}

// `git worktree add args`: made with --no-checkout, cloned when it can be, then checked out (as git does unless
// --no-checkout was asked for; a clone is always checked out, since its files are already there).
export function add(args: readonly string[], opts: Options): number {
  const repo = opts.cwd;
  const before = worktrees(opts, repo);
  const plain = !args.includes('--no-checkout');
  const made = run(
    [opts.git, 'worktree', 'add', '--no-checkout', ...args.filter((a) => a !== '--no-checkout')],
    repo,
    false,
  );
  if (made.code) return made.code;
  const fresh = [...worktrees(opts, repo)].filter((w) => !before.has(w)).toSorted();
  const path = fresh[0];
  if (fresh.length !== 1 || path === undefined) return 0;
  let cloned = false;
  const main = mainCheckout(opts, repo);
  if (realpathSync(main) !== realpathSync(path)) {
    try {
      clone(opts, main, path);
      cloned = true;
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      opts.err(`agent-git-worktree: a plain checkout instead of a clone (${error.message})\n`);
    }
  }
  if (plain || cloned) return run([opts.git, '-C', path, 'reset', '-q', '--hard', 'HEAD'], undefined, false).code;
  return 0;
}

export function main(argv: readonly string[], opts: Options = defaults()): number {
  if (argv[0] !== 'add') {
    opts.err('usage: agent-git-worktree add <git worktree add arguments>\n');
    return 2;
  }
  return add(argv.slice(1), opts);
}
