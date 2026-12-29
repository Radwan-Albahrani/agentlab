// The repository folder the pull request was opened from. Nothing here touches the person's branches or files.
import { Context, Effect, Layer } from 'effect';
import { PrStackFailed } from './errors.ts';
import { PrStacksRunClient } from './run.client.ts';
import { repoOf, type Repo } from './utils/shapes.ts';

type Answer<A> = Effect.Effect<A, PrStackFailed>;

export class PrStacksGitClient extends Context.Service<
  PrStacksGitClient,
  {
    readonly remotes: (dir: string) => Answer<{ remote: string; repo: Repo }[]>; // origin first
    readonly branch: (dir: string) => Answer<string>;
    readonly shallow: (dir: string) => Answer<boolean>;
    readonly has: (dir: string, commit: string) => Answer<boolean>;
    readonly fetch: (dir: string, remote: string, what: readonly string[]) => Answer<void>;
    readonly mergeBase: (dir: string, a: string, b: string) => Answer<string>; // '' when they share nothing
    readonly isAncestor: (dir: string, commit: string, of: string) => Answer<boolean>;
    readonly past: (dir: string, commit: string, trunks: readonly string[]) => Answer<number>; // commits in none of them
  }
>()('agentlab/pr-stacks/PrStacksGitClient', {
  make: Effect.gen(function* make() {
    const runner = yield* PrStacksRunClient;
    const git = (dir: string, ...args: string[]) => runner.run(['git', '-C', dir, ...args]);
    const out = (dir: string, ...args: string[]) =>
      Effect.flatMap(git(dir, ...args), (ran) =>
        ran.code === 0
          ? Effect.succeed(ran.stdout.trim())
          : Effect.fail(new PrStackFailed({ why: `git ${args[0]}: ${ran.stderr.trim()}` })),
      );
    const ok = (dir: string, ...args: string[]) => Effect.map(git(dir, ...args), (ran) => ran.code === 0);

    return {
      remotes: (dir) =>
        Effect.map(out(dir, 'config', '--get-regexp', String.raw`^remote\..*\.url$`), (lines) =>
          lines
            .split('\n')
            .flatMap((line) => {
              const [key = '', url = ''] = line.split(' ');
              const repo = repoOf(url);
              return repo ? [{ remote: key.slice('remote.'.length, -'.url'.length), repo }] : [];
            })
            .toSorted((a, b) => Number(b.remote === 'origin') - Number(a.remote === 'origin')),
        ),
      branch: (dir) => out(dir, 'rev-parse', '--abbrev-ref', 'HEAD'),
      shallow: (dir) => Effect.map(out(dir, 'rev-parse', '--is-shallow-repository'), (said) => said === 'true'),
      has: (dir, commit) => ok(dir, 'cat-file', '-e', `${commit}^{commit}`),
      fetch: (dir, remote, what) =>
        Effect.asVoid(
          out(
            dir,
            'fetch',
            '--quiet',
            '--no-tags',
            '--no-write-fetch-head',
            '--no-recurse-submodules',
            remote,
            ...what,
          ),
        ),
      mergeBase: (dir, a, b) =>
        Effect.map(git(dir, 'merge-base', a, b), (ran) => (ran.code === 0 ? ran.stdout.trim() : '')),
      isAncestor: (dir, commit, of) => ok(dir, 'merge-base', '--is-ancestor', commit, of),
      past: (dir, commit, trunks) => Effect.map(out(dir, 'rev-list', '--count', commit, '--not', ...trunks), Number),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PrStacksRunClient.layer));
}
