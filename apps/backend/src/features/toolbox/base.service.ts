// Where a new branch starts. Nothing fetches or moves the local default branch by itself, so "main", the main checkout's
// HEAD and no start point at all are often weeks old: those start at a freshly fetched origin/<default> instead. A base
// somebody chose (another branch, a tag, a linked worktree's commit, work that is on no remote) is never moved.
import { existsSync, mkdirSync, readdirSync, readlinkSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { lockTreeEffect } from '@agentlab/platform/files/tree-lock';
import { Context, Effect, Layer } from 'effect';
import { addArguments, worktreeBlocks, type BaseOptions } from './utils/base.ts';

const FETCHED = 'agentlab-fetched'; // in the common git folder: when the default branch was last asked for
const FETCHING = 'agentlab-fetching'; // and who is asking now
const FRESH_MS = 30_000; // many worktrees made at once share one fetch
const STALE_MS = 60_000; // a fetch this old was killed with its lock still there
const OPERATIONS = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG'];

export interface ToolboxBase {
  // the commit a new branch should start at instead of `start` (undefined: the caller named none); `start` itself when
  // that is git's choice to make
  readonly startOf: (start: string) => Effect.Effect<string>;
  // `git worktree add`'s arguments with a fresh base where they make a new branch; as given when they don't, or when in
  // doubt (an option this does not know, a detached or orphan checkout)
  readonly addArgs: (args: readonly string[]) => Effect.Effect<string[]>;
  readonly follow: Effect.Effect<void>; // fetches the default branch and fast-forwards it where that loses nothing
}

export class ToolboxBaseService extends Context.Service<ToolboxBaseService, ToolboxBase>()(
  'agentlab/toolbox/ToolboxBaseService',
) {
  static make(o: BaseOptions): ToolboxBase {
    const git = (args: string[], cwd = o.cwd, ms?: number) =>
      Effect.sync(() => {
        const p = Bun.spawnSync([o.git, ...args], {
          cwd,
          stdin: 'ignore',
          stderr: 'ignore',
          stdout: 'pipe',
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          ...(ms ? { timeout: ms } : {}),
        });
        return { ok: p.success, out: p.stdout.toString().trim() };
      });
    const out = (args: string[], cwd?: string) => Effect.map(git(args, cwd), (p) => p.out);
    const commitOf = (ref: string) => out(['rev-parse', '-q', '--verify', '--end-of-options', `${ref}^{commit}`]);
    const behind = (commit: string, of: string) =>
      commit === of ? Effect.succeed(false) : Effect.map(git(['merge-base', '--is-ancestor', commit, of]), (p) => p.ok);
    const worktrees = Effect.map(out(['worktree', 'list', '--porcelain']), worktreeBlocks);

    const age = (path: string) => Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);

    // Whether this caller is the one to fetch; else it waits for the one that is.
    const claim = (lock: string) =>
      Effect.sync(() => {
        if (existsSync(lock) && age(lock) > STALE_MS) rmdirSync(lock);
        try {
          mkdirSync(lock); // whoever makes this folder fetches
          return true;
        } catch {
          const until = Date.now() + o.fetchMs + 1000;
          while (existsSync(lock) && Date.now() < until) Bun.sleepSync(100);
          return false;
        }
      });

    // One fetch of origin's default branch for everyone who asks within FRESH_MS; a failure leaves the refs as they are.
    const refresh = (common: string, branch: string) =>
      Effect.gen(function* fetching() {
        const stamp = join(common, FETCHED);
        const lock = join(common, FETCHING);
        if (age(stamp) < FRESH_MS || !(yield* claim(lock))) return;
        if (age(stamp) < FRESH_MS) {
          rmdirSync(lock); // another caller fetched and let go between the two looks
          return;
        }
        const quiet = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
        const refspec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
        yield* git([...quiet, 'fetch', '--quiet', '--no-tags', 'origin', refspec], o.cwd, o.fetchMs).pipe(
          Effect.andThen(
            Effect.sync(() => {
              writeFileSync(stamp, '');
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              rmdirSync(lock);
            }),
          ),
        );
      });

    // The local default branch follows origin's while it has no commits of its own: a fast-forward only, and in the
    // checkout that holds it only when nothing tracked is changed there.
    const keepCurrent = (branch: string, remote: string) =>
      Effect.gen(function* keeping() {
        const local = yield* commitOf(`refs/heads/${branch}`);
        if (!local || !(yield* behind(local, remote))) return;
        const holder = (yield* worktrees).find((w) => w.branch === branch);
        if (!holder) {
          yield* git(['update-ref', '-m', 'agentlab: fast-forward', `refs/heads/${branch}`, remote, local]);
          return;
        }
        const gitDir = yield* out(['rev-parse', '--path-format=absolute', '--git-dir'], holder.path);
        const unlock = yield* lockTreeEffect(gitDir);
        if (!unlock) return; // the code index is reading these files: the next pass
        yield* Effect.gen(function* forwarding() {
          const status = yield* git(['--no-optional-locks', 'status', '--porcelain', '-uno'], holder.path);
          if (!status.ok || status.out) return;
          yield* git(['-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--quiet', remote], holder.path);
        }).pipe(Effect.ensuring(Effect.sync(unlock)));
      });

    // Whether a process works in `folder`.
    const inUse = (folder: string) =>
      Effect.sync(() =>
        (existsSync(o.proc) ? readdirSync(o.proc) : []).some((pid) => {
          if (!/^\d+$/.test(pid) || Number(pid) === process.pid) return false;
          try {
            return `${readlinkSync(join(o.proc, pid, 'cwd'))}/`.startsWith(`${folder}/`);
          } catch {
            return false; // gone, or another user's
          }
        }),
      );

    // A main checkout left on another branch goes back to the default one, when nothing there can be lost or disturbed:
    // nothing uncommitted or untracked, every commit on a remote, no operation under way, nobody working in it, and its
    // HEAD not moved for a day. The branch stays.
    const goBack = (common: string, branch: string) =>
      Effect.gen(function* returning() {
        const top = yield* out(['rev-parse', '--path-format=absolute', '--show-toplevel']);
        const gitDir = yield* out(['rev-parse', '--path-format=absolute', '--git-dir']);
        const on = yield* out(['symbolic-ref', '-q', '--short', 'HEAD']);
        if (!top || gitDir !== common || on === branch) return;
        if (OPERATIONS.some((state) => existsSync(join(gitDir, state)))) return;
        if (['HEAD', 'logs/HEAD'].some((file) => age(join(gitDir, file)) < o.quietMs)) return;
        const unlock = yield* lockTreeEffect(gitDir);
        if (!unlock) return;
        yield* Effect.gen(function* switching() {
          const status = yield* git(['--no-optional-locks', 'status', '--porcelain']);
          if (!status.ok || status.out) return;
          const unpushed = yield* git(['rev-list', '-n1', 'HEAD', '--not', '--remotes']);
          if (!unpushed.ok || unpushed.out || (yield* inUse(top))) return;
          const quiet = ['-c', 'core.hooksPath=/dev/null', 'switch', '--quiet', branch];
          if (!(yield* git(quiet)).ok) return; // another worktree holds it
          o.err(`agent-git-worktree: ${top} was left on ${on || 'no branch'}: back on ${branch}, the branch stays\n`);
        }).pipe(Effect.ensuring(Effect.sync(unlock)));
      });

    // The checkout's default branch brought up to origin's, where it has one.
    const follow = Effect.gen(function* following() {
      const head = yield* out(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
      const branch = head.replace('refs/remotes/origin/', '');
      const common = yield* out(['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (!branch || !common) return;
      yield* goBack(common, branch);
      yield* refresh(common, branch);
      const remote = yield* commitOf(head);
      if (remote) yield* keepCurrent(branch, remote);
    });

    const freshBase = (start: string | undefined): Effect.Effect<string | undefined> =>
      Effect.gen(function* choosing() {
        if (process.env['GIT_DIR']) return undefined; // somebody drives git by hand: leave it
        const head = yield* out(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
        const branch = head.replace('refs/remotes/origin/', '');
        if (!branch) return undefined;
        const [main] = yield* worktrees;
        const dirs = yield* out(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
        const [dir, common] = dirs.split('\n');
        if (!main || main.bare || !dir || !common) return undefined;
        const local = yield* commitOf(`refs/heads/${branch}`);
        const named = (name: string) => [name, `refs/heads/${name}`, `heads/${name}`].includes(start ?? '');

        let kind: 'default' | 'main' | 'remote' | undefined;
        let commit = '';
        if (start === undefined || start === 'HEAD' || start === '@') {
          if (dir === common) [kind, commit] = ['main', main.head]; // a linked worktree's HEAD was chosen by being there
        } else if (named(branch)) [kind, commit] = ['default', local];
        else if ([`origin/${branch}`, head, `remotes/origin/${branch}`].includes(start)) {
          kind = 'remote';
        } else if (!o.agent) {
          // what T3 passes when nobody chose: the main checkout's branch or commit, or an older main as a commit
          const sha = /^([\da-f]{40}|[\da-f]{64})$/.test(start) ? start : '';
          if ((main.branch && named(main.branch)) || sha === main.head) [kind, commit] = ['main', main.head];
          else if (sha) {
            const past = yield* out(['log', '-g', '--format=%H', `refs/heads/${branch}`]);
            if (past.split('\n').includes(sha)) [kind, commit] = ['default', sha];
          }
        }
        if (!kind) return undefined;

        yield* refresh(common, branch);
        const remote = yield* commitOf(head);
        if (!remote) return undefined;
        yield* keepCurrent(branch, remote);
        if (kind === 'remote' || !commit || commit === remote) return undefined;
        if (kind === 'main' && main.branch !== branch) {
          // another branch in the main checkout: left there, not chosen, unless it holds work that is nowhere else
          if (yield* out(['rev-list', '-n1', commit, '--not', '--remotes'])) return undefined;
        } else if (!(yield* behind(commit, remote))) return undefined; // commits of its own
        const was = start ?? (main.branch || 'the main checkout');
        o.err(`agent-git-worktree: starting at origin/${branch} (${remote.slice(0, 10)}), not the older ${was}\n`);
        return remote;
      });

    const addArgs = (args: readonly string[]) =>
      Effect.gen(function* rewriting() {
        const same = [...args];
        const add = addArguments(args);
        if (!add) return same;
        const { path, start, named } = add;
        if (!named) {
          if (start !== undefined) return same; // an existing branch or a commit to look at
          const branch = basename(args[path] ?? '');
          if (yield* out(['for-each-ref', `refs/heads/${branch}`, `refs/remotes/*/${branch}`])) return same;
          const base = yield* freshBase(undefined);
          return base ? ['-b', branch, ...same, base] : same;
        }
        const base = yield* freshBase(start === undefined ? undefined : args[start]);
        if (base) same.splice(start ?? same.length, start === undefined ? 0 : 1, base);
        return same;
      });

    return { startOf: (start) => Effect.map(freshBase(start), (base) => base ?? start), addArgs, follow };
  }

  static layer(options: BaseOptions): Layer.Layer<ToolboxBaseService> {
    return Layer.sync(this, () => ToolboxBaseService.make(options));
  }
}
