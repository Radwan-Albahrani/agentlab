// `git worktree add`, cloned: the options, and the plain parts of reading git's answers and a checkout's packages.
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { Effect } from 'effect';
import type { BaseOptions } from './base.ts';

export interface Options extends BaseOptions {
  git: string;
  clone: string[]; // the copy command; fails, rather than copying, where the disk can't clone
  subvolume: string[]; // makes a btrfs subvolume; fails on any other disk
  snapshot: string[]; // makes a new subvolume holding what another one holds, at once whatever its size
  keepLater: (checkout: string) => Effect.Effect<void>; // keeps this checkout's packages for the next worktree, after this command
  refreshLater: (path: string) => Effect.Effect<void>; // has git note a cloned worktree's files as they are on its disk
  protect: boolean; // the owner's "Protect main": off, `follow` leaves every checkout alone
  chat: string; // the chat asking (T3CODE_THREAD_ID), '' outside one: a worktree it makes is noted as its own
}

// In a worktree's own git folder: the chat that made it by hand, so a finished review takes it along.
export const MADE_BY = 'agentlab-chat';

const MANAGER = /^(bun|npm|pnpm|yarn)(-cli)?(\.c?js)?$/;
const WRITES = new Set([
  'install',
  'i',
  'ci',
  'add',
  'update',
  'up',
  'upgrade',
  'remove',
  'rm',
  'uninstall',
  'rebuild',
]);

const RUNNERS = new Set(['node', 'bun', 'agent-throttle-run']); // run a package manager's script, or wrap it

// A package manager writing packages, by its command line: the program itself, not a shell that names one.
export function installs(cmdline: string): boolean {
  const [first = '', ...more] = cmdline.split('\0').filter(Boolean);
  const words = [...first.split(' '), ...more]; // npm titles its process "npm install"
  const name = () => basename(words[0] ?? '');
  const runs = (word = '') => word === 'agent-throttle-run' || MANAGER.test(word);
  while (RUNNERS.has(name()) && runs(basename(words[1] ?? ''))) words.shift();
  if (!MANAGER.test(name())) return false;
  return words.slice(1).some((word) => WRITES.has(word)) || (words.length === 1 && name().startsWith('yarn'));
}

export const SKIP = new Set(['.git', '.turbo']); // git's own (the worktree has its link), and a build cache no worktree needs

// Where a repository keeps the copies of installed packages that new worktrees get, and how many it keeps.
export const KEPT = 'agentlab-packages';
export const KEPT_MOST = 3;

const LOCKS = new Set([
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);
const CONFIG = new Set([
  'bunfig.toml',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  'pnpm-workspace.yaml',
  '.pnpmfile.cjs',
  '.pnpmfile.mjs',
]);
const PATCHES = new Set(['patches', '.yarn']); // folders an install reads
export const INSTALLED = ['', '.bun', '.pnpm', '.package-lock.json', '.yarn-state.yml']; // what an install touches in node_modules

export interface Done {
  code: number;
  stdout: string;
  stderr: string;
}

// What a commit installs.
export interface Deps {
  key: string; // another value once anything an install depends on differs
  inputs: string[]; // those files
  locks: string[];
  dirs: string[]; // where its packages can be: the node_modules of each package
}

// From `git ls-tree -r -z`; undefined for a commit without a lockfile.
export function dependencies(tree: string): Deps | undefined {
  const hash = createHash('sha256');
  const inputs: string[] = [];
  const locks: string[] = [];
  const dirs = new Set<string>();
  for (const record of tree.split('\0')) {
    const path = record.slice(record.indexOf('\t') + 1);
    const parts = path.split('/');
    const name = parts.pop() ?? '';
    if (parts.includes('node_modules')) continue;
    const lock = LOCKS.has(name);
    if (lock || name === 'package.json') dirs.add(join(...parts, 'node_modules'));
    if (lock) locks.push(path);
    if (lock || CONFIG.has(name) || parts.some((part) => PATCHES.has(part))) {
      inputs.push(path);
      hash.update(record).update('\0');
    }
  }
  if (!locks.length) return undefined;
  return { key: hash.digest('hex').slice(0, 24), inputs, locks, dirs: [...dirs].toSorted() };
}

// Whether this folder of packages is where an install puts everything (beside a lockfile), not a workspace's own.
export const isRoot = (deps: Deps, dir: string): boolean => deps.locks.some((lock) => dirname(lock) === dirname(dir));

// The paths `git worktree list --porcelain` names.
export function worktreePaths(porcelain: string): Set<string> {
  return new Set(
    porcelain
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice('worktree '.length)),
  );
}
