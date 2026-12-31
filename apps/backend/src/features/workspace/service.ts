// The agent's workspace: the repositories cloned in it, what git tracks in each and what the model is shown of one, and
// the repository a Docket run works in (utils/repos.ts holds the rules of the pick).
import { githubName, type WorkspaceRepo } from '@agentlab/core/docket-repo';
import { Context, Effect, Layer } from 'effect';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Runner } from '@/core/runner.ts';
import { WorkspaceHost } from './utils/host.ts';
import { aboutText, pick, type Clues, type Picked, type Workspace } from './utils/repos.ts';

export class WorkspaceService extends Context.Service<
  WorkspaceService,
  {
    readonly repos: Effect.Effect<WorkspaceRepo[]>;
    readonly files: (folder: string) => Effect.Effect<string[]>;
    readonly about: (folder: string) => Effect.Effect<string>;
    // the folder a run works in when neither the board nor the issue's project names one (undefined: none can be told)
    readonly pick: (ask: (prompt: string) => Promise<string>, clues: Clues) => Effect.Effect<Picked | undefined>;
    // the same workspace for the callers that still run on promises (the runs' and the watches' deps)
    readonly plain: Workspace;
  }
>()('agentlab/workspace/WorkspaceService', {
  make: Effect.gen(function* make() {
    const { root, sh } = yield* WorkspaceHost;
    const run = (yield* Runner).promise;
    // a repository's file list is read once per HEAD
    const listed = new Map<string, { head: string; files: string[] }>();
    const git = (folder: string, args: string[]) =>
      Effect.promise(async () => {
        const r = await sh.exec(['git', '-C', join(root, folder), ...args], { timeoutMs: 30_000 });
        return r.code === 0 ? r.stdout : '';
      });
    const repos = Effect.gen(function* repos() {
      const names = yield* Effect.sync(() => {
        try {
          return readdirSync(root)
            .sort()
            .filter((n) => !n.startsWith('.') && existsSync(join(root, n, '.git')));
        } catch {
          return [];
        }
      });
      return yield* Effect.forEach(
        names,
        (folder) =>
          Effect.map(git(folder, ['remote', 'get-url', 'origin']), (origin) => ({
            folder,
            github: githubName(origin),
          })),
        { concurrency: 'unbounded' },
      );
    });
    const files = (folder: string) =>
      Effect.gen(function* files() {
        const head = (yield* git(folder, ['rev-parse', 'HEAD'])).trim();
        const kept = listed.get(folder);
        if (head && kept?.head === head) return kept.files;
        const names = (yield* git(folder, ['ls-files'])).split('\n').filter(Boolean);
        if (head) listed.set(folder, { head, files: names });
        return names;
      });
    // a commit the checkout lacks is fetched first; the word is a fixed string git reads, never a shell
    const holding = (folder: string, sha: string, word: string) =>
      Effect.gen(function* holding() {
        const has = git(folder, ['rev-parse', '--verify', '-q', `${sha}^{commit}`]);
        if (!(yield* has)) yield* git(folder, ['fetch', '--quiet', 'origin', sha]);
        const found = yield* git(folder, ['grep', '-I', '-l', '-z', '-F', '-e', word, sha]);
        const names = found.split('\0').filter(Boolean).slice(0, 40);
        return yield* Effect.forEach(names, (name) => git(folder, ['show', name]));
      });
    const aboutNow = (folder: string): string => {
      const dir = join(root, folder);
      let top: string[];
      try {
        top = readdirSync(dir)
          .filter((n) => !n.startsWith('.'))
          .sort();
      } catch {
        return '';
      }
      const readme = top.find((n) => /^readme(\.\w+)?$/i.test(n));
      let text = '';
      if (readme) {
        try {
          text = readFileSync(join(dir, readme), 'utf8').slice(0, 4000);
        } catch {
          text = '';
        }
      }
      return aboutText(top, text);
    };
    const about = (folder: string) => Effect.sync(() => aboutNow(folder));
    const checkout = async (dir: string, since: string, offBase = false) => {
      const at = async (...args: string[]) => {
        const r = await sh.exec(['git', '--no-optional-locks', '-C', dir, ...args], { timeoutMs: 30_000 });
        return r.code === 0 ? r.stdout : undefined;
      };
      const head = (await at('rev-parse', 'HEAD'))?.trim();
      const status = await at('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all');
      if (!head || status === undefined) return undefined;
      const paths = status
        .split('\0')
        .filter(Boolean)
        .map((line) => line.slice(3));
      // a changed file's content says whether it changed again; a deleted one has none
      const files = paths.slice(0, 500).filter((p) => lstatSync(join(dir, p), { throwIfNoEntry: false })?.isFile());
      const hashes = files.length ? ((await at('hash-object', '--', ...files)) ?? '').split('\n') : [];
      const hashOf = new Map(files.map((p, i) => [p, hashes[i] ?? '']));
      // with no remote's default branch to leave out, every commit past `since` counts
      const own = offBase
        ? await at('rev-list', '--count', 'HEAD', '^origin/HEAD', ...(since ? [`^${since}`] : []))
        : undefined;
      const count = own ?? (since && since !== head ? await at('rev-list', '--count', `${since}..HEAD`) : undefined);
      return { head, ahead: Number(count ?? 0) > 0, dirty: paths.map((p) => `${p} ${hashOf.get(p) ?? ''}`) };
    };
    const plain: Workspace = {
      checkout,
      repos: () => run(repos),
      files: (folder) => run(files(folder)),
      holding: (folder, sha, word) => run(holding(folder, sha, word)),
      about: aboutNow,
    };
    return {
      repos,
      files,
      about,
      pick: (ask, clues) => Effect.promise(() => pick(plain, ask, clues)),
      plain,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
