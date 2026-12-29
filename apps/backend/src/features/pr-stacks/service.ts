// After a pull request is opened: when it builds on another of its author's (or another builds on it), make them one
// GitHub stack. It only retargets a base and adds to a stack; it never pushes, rebases or fails what was done.
import { Context, Effect, Layer } from 'effect';
import { PrStackFailed } from './errors.ts';
import { PrStacksGitClient } from './git.client.ts';
import { PrStacksGithubClient } from './github.client.ts';
import { PrStacksRelatedService } from './related.service.ts';
import { joined, refused, unsure } from './utils/notes.ts';
import { LONG_LIVED, MAX_LAYERS, pullOf, type Pull, type Repo } from './utils/shapes.ts';

export type Opened = { dir: string } & ({ url: string } | { branch: string; repo?: string });

export interface Budget {
  workMs: number; // everything up to the last write
  undoMs: number; // putting a base back after it
}

const BUDGET: Budget = { workMs: 16_000, undoMs: 4000 };

export class PrStacksService extends Context.Service<
  PrStacksService,
  {
    // the note for the one who opened it; '' when there is nothing to say. Never fails.
    readonly after: (opened: Opened) => Effect.Effect<string>;
  }
>()('agentlab/pr-stacks/PrStacksService', {
  make: (budget: Budget) =>
    Effect.gen(function* make() {
      const git = yield* PrStacksGitClient;
      const github = yield* PrStacksGithubClient;
      const finding = yield* PrStacksRelatedService;

      // The folder's remote for the pull request's repository, and the pull request.
      const find = (opened: Opened) =>
        Effect.gen(function* looking() {
          const remotes = yield* git.remotes(opened.dir);
          if ('url' in opened) {
            const at = pullOf(opened.url);
            const remote = at && remotes.find((r) => r.repo.name.toLowerCase() === at.name.toLowerCase());
            if (!at || !remote) return undefined;
            return { remote: remote.remote, repo: at, pull: yield* github.pull(at, at.number) };
          }
          const named = opened.repo?.split('/').slice(-2).join('/').toLowerCase();
          const remote = named ? remotes.find((r) => r.repo.name.toLowerCase() === named) : remotes[0];
          if (!remote) return undefined;
          const branch = opened.branch || (yield* git.branch(opened.dir));
          const found = yield* github.ofBranch(remote.repo, branch);
          if (!found) return undefined;
          return { remote: remote.remote, repo: remote.repo, pull: yield* github.pull(remote.repo, found.number) };
        });

      // upper goes on lower: onto lower's stack, or a new one with what lower's base already chains under it.
      const join = (repo: Repo, mine: readonly Pull[], lower: Pull, upper: Pull, moved: boolean, deadline: number) =>
        Effect.gen(function* joining() {
          const inTime = <A>(effect: Effect.Effect<A, PrStackFailed>) =>
            effect.pipe(
              Effect.timeoutOrElse({
                duration: Math.max(1, deadline - Date.now()),
                orElse: () => Effect.fail(new PrStackFailed({ why: 'GitHub took too long' })),
              }),
            );
          const own = yield* inTime(github.stackOf(repo, upper.number));
          if (own) {
            const has = own.pull_requests.some((p) => p.number === lower.number);
            return has ? '' : refused(upper, lower, `#${upper.number} is already in another stack`);
          }
          const add = [upper.number];
          const below = new Set([upper.number]);
          let at = lower;
          let stack = yield* inTime(github.stackOf(repo, at.number));
          while (!stack) {
            add.unshift(at.number);
            below.add(at.number);
            const next = mine.find((p) => p.head.ref === at.base.ref && !LONG_LIVED.test(p.head.ref));
            if (!next || below.has(next.number) || add.length > MAX_LAYERS) break;
            at = next;
            stack = yield* inTime(github.stackOf(repo, at.number));
          }
          const layers = stack?.pull_requests.map((p) => p.number) ?? [];
          if (stack && layers.at(-1) !== at.number)
            return refused(
              upper,
              lower,
              `#${at.number} already has #${layers[layers.indexOf(at.number) + 1]} on top of it in its stack`,
            );
          if (layers.length + add.length > MAX_LAYERS)
            return refused(upper, lower, `a stack holds at most ${MAX_LAYERS} pull requests`);

          const retarget = upper.base.ref !== lower.head.ref;
          const stacked = Effect.gen(function* writing() {
            if (retarget) yield* github.retarget(repo, upper.number, lower.head.ref);
            yield* stack ? github.growStack(repo, stack.number, add) : github.createStack(repo, add);
          });
          const failed = yield* inTime(stacked).pipe(
            Effect.as(''),
            Effect.catchTag('PrStackFailed', (error) => Effect.succeed(error.why)),
          );
          if (failed) {
            const undo = Effect.gen(function* undoing() {
              // a write that was slow to answer may still have happened
              if (yield* github.stackOf(repo, upper.number)) return true;
              if (retarget) yield* github.retarget(repo, upper.number, upper.base.ref);
              return false;
            }).pipe(
              Effect.timeout(budget.undoMs),
              Effect.orElseSucceed(() => undefined),
            );
            const done = yield* undo;
            if (done !== true) {
              const left =
                done === undefined && retarget ? ` Check #${upper.number}'s base: it may be ${lower.head.ref}.` : '';
              return refused(upper, lower, `GitHub would not stack them: ${failed}`) + left;
            }
          }
          return joined(upper, lower, [...layers, ...add], moved);
        });

      const after = (opened: Opened) =>
        Effect.gen(function* stacking() {
          const deadline = Date.now() + budget.workMs;
          const looked = yield* Effect.gen(function* reading() {
            const found = yield* find(opened);
            if (!found) return undefined;
            const { remote, repo, pull } = found;
            if (pull.state !== 'open' || pull.head.repo?.full_name !== pull.base.repo?.full_name) return undefined;
            const mine = (yield* github.open(repo)).filter(
              (p) =>
                p.number !== pull.number &&
                p.user?.login === pull.user?.login &&
                p.head.repo?.full_name === pull.head.repo?.full_name,
            );
            const related = yield* finding.related(opened.dir, remote, repo, pull, mine);
            return { repo, pull, mine, related };
          }).pipe(Effect.timeout(budget.workMs));
          if (!looked) return '';
          const { repo, pull, mine, related } = looked;
          const { parent, child, ambiguous } = related;
          if (ambiguous) return unsure(pull, ambiguous);
          const notes: string[] = [];
          const link = (lower: Pull, upper: Pull, moved: boolean) =>
            join(repo, mine, lower, upper, moved, deadline).pipe(
              Effect.catchTag('PrStackFailed', (error) =>
                Effect.succeed(
                  refused(
                    upper,
                    lower,
                    error.status === 404 ? 'stacked pull requests are not enabled for this repository' : error.why,
                  ),
                ),
              ),
            );
          if (parent) notes.push(yield* link(parent.pull, pull, parent.moved));
          if (child) {
            const based = parent ? { ...pull, base: { ...pull.base, ref: parent.pull.head.ref } } : pull;
            notes.push(yield* link(based, child, false));
          }
          return notes.filter(Boolean).join('\n');
        }).pipe(Effect.orElseSucceed(() => ''));

      return { after };
    }),
}) {
  static layer(budget = BUDGET) {
    return Layer.effect(this, this.make(budget));
  }
}
