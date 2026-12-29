// Which of the author's open pull requests a new one builds on, and which build on it, read from the commits they share.
import { Context, Effect, Layer } from 'effect';
import type { PrStackFailed } from './errors.ts';
import { PrStacksGitClient } from './git.client.ts';
import { PrStacksGithubClient } from './github.client.ts';
import { LONG_LIVED, type Pull, type Repo } from './utils/shapes.ts';

export interface Related {
  parent?: { pull: Pull; moved: boolean }; // moved: it has commits the new one lacks
  child?: Pull;
  ambiguous?: number[]; // several could be the one it builds on
}

interface Under {
  pull: Pull;
  shared: number; // commits past the trunk
  base: string; // the commit both have
  whole: boolean; // the new one holds all of it
}

export class PrStacksRelatedService extends Context.Service<
  PrStacksRelatedService,
  {
    // mine: the author's other open pull requests from branches of this repository
    readonly related: (
      dir: string,
      remote: string,
      repo: Repo,
      pull: Pull,
      mine: readonly Pull[],
    ) => Effect.Effect<Related, PrStackFailed>;
  }
>()('agentlab/pr-stacks/PrStacksRelatedService', {
  make: Effect.gen(function* make() {
    const git = yield* PrStacksGitClient;
    const github = yield* PrStacksGithubClient;

    // Brings in the trunk and the heads that are not here; returns the trunks' refs.
    const fetched = (dir: string, remote: string, pull: Pull, mine: readonly Pull[]) =>
      Effect.gen(function* fetching() {
        const heads = new Set(mine.map((p) => p.head.ref).filter((ref) => !LONG_LIVED.test(ref)));
        const trunks = new Set([
          pull.base.repo?.default_branch ?? pull.base.ref,
          ...[pull, ...mine].map((p) => p.base.ref).filter((ref) => !heads.has(ref)),
          ...mine.map((p) => p.head.ref).filter((ref) => LONG_LIVED.test(ref)),
        ]);
        const want = [...trunks].map((ref) => `+refs/heads/${ref}:refs/remotes/${remote}/${ref}`);
        for (const p of [pull, ...mine])
          if (!(yield* git.has(dir, p.head.sha))) want.push(`refs/pull/${p.number}/head`);
        // a shallow clone hides where branches part
        if (yield* git.shallow(dir)) want.unshift('--unshallow');
        yield* git.fetch(dir, remote, want);
        return [...trunks].map((ref) => `refs/remotes/${remote}/${ref}`);
      });

    // Siblings share their parent's commits: when it is merged or closed, they are not each other's parent.
    const inherited = (dir: string, under: Under, closed: readonly Pull[]) =>
      Effect.gen(function* inheriting() {
        for (const gone of closed) {
          if (gone.user?.login !== under.pull.user?.login || gone.number >= under.pull.number) continue;
          if (gone.head.ref === under.pull.head.ref) continue;
          if (gone.head.sha === under.base) return true;
          if ((yield* git.has(dir, gone.head.sha)) && (yield* git.isAncestor(dir, under.base, gone.head.sha)))
            return true;
        }
        return false;
      });

    // The nearest of those it shares work with.
    const parentOf = (dir: string, repo: Repo, unders: readonly Under[]) =>
      Effect.gen(function* choosing() {
        let left = [...unders];
        if (left.some((u) => !u.whole)) {
          const closed = yield* github.closed(repo);
          const kept: Under[] = [];
          for (const u of left) if (u.whole || !(yield* inherited(dir, u, closed))) kept.push(u);
          left = kept;
        }
        const most = Math.max(...left.map((u) => u.shared));
        let tied = left.filter((u) => u.shared === most);
        if (tied.some((u) => u.whole)) tied = tied.filter((u) => u.whole);
        // one stacked on another of them is beside the new one, not under it
        if (tied.length > 1) {
          const refs = new Set(tied.map((u) => u.pull.head.ref));
          tied = tied.filter((u) => !refs.has(u.pull.base.ref));
        }
        const [only, second] = tied;
        if (second) return { ambiguous: tied.map((u) => u.pull.number).toSorted((a, b) => a - b) };
        return only ? { parent: { pull: only.pull, moved: !only.whole } } : {};
      });

    // The lowest of those that hold all of it: the one all the others hold.
    const childOf = (dir: string, above: readonly Pull[]) =>
      Effect.gen(function* choosing() {
        for (const low of above) {
          let holds = true;
          for (const other of above) holds &&= yield* git.isAncestor(dir, low.head.sha, other.head.sha);
          if (holds) return low;
        }
        return undefined;
      });

    return {
      related: (dir, remote, repo, pull, mine) =>
        Effect.gen(function* relating() {
          const others = mine.filter((p) => !LONG_LIVED.test(p.head.ref) && p.head.sha !== pull.head.sha);
          if (others.length === 0 || LONG_LIVED.test(pull.head.ref)) return {};
          const trunks = yield* fetched(dir, remote, pull, mine);
          const unders: Under[] = [];
          const above: Pull[] = [];
          for (const other of others) {
            const base = yield* git.mergeBase(dir, pull.head.sha, other.head.sha);
            const shared = base ? yield* git.past(dir, base, trunks) : 0;
            if (shared === 0) continue;
            if (base === pull.head.sha) above.push(other);
            else unders.push({ pull: other, shared, base, whole: base === other.head.sha });
          }
          const under: Related = unders.length === 0 ? {} : yield* parentOf(dir, repo, unders);
          const child = yield* childOf(dir, above);
          return child ? { ...under, child } : under;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
