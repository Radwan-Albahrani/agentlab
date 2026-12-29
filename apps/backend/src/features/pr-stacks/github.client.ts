// GitHub's REST API through `gh api` (never GraphQL, whose limit agents run out of): pull requests and stacks.
import { Context, Effect, Layer } from 'effect';
import { z } from 'zod';
import { PrStackFailed } from './errors.ts';
import { PrStacksRunClient } from './run.client.ts';
import { Pull, Stack, type Repo } from './utils/shapes.ts';

type Answer<A> = Effect.Effect<A, PrStackFailed>;

export class PrStacksGithubClient extends Context.Service<
  PrStacksGithubClient,
  {
    readonly pull: (repo: Repo, number: number) => Answer<Pull>;
    readonly open: (repo: Repo) => Answer<Pull[]>; // the newest 300
    readonly closed: (repo: Repo) => Answer<Pull[]>; // the 100 last touched
    readonly ofBranch: (repo: Repo, branch: string) => Answer<Pull | undefined>;
    readonly stackOf: (repo: Repo, number: number) => Answer<Stack | undefined>; // status 404: stacks are not enabled
    readonly retarget: (repo: Repo, number: number, base: string) => Answer<void>;
    readonly createStack: (repo: Repo, numbers: readonly number[]) => Answer<void>; // bottom to top
    readonly growStack: (repo: Repo, stack: number, numbers: readonly number[]) => Answer<void>; // onto its top
  }
>()('agentlab/pr-stacks/PrStacksGithubClient', {
  make: Effect.gen(function* make() {
    const runner = yield* PrStacksRunClient;

    const call = <T>(repo: Repo, shape: z.ZodType<T>, path: string, method = 'GET', body?: unknown): Answer<T> =>
      Effect.gen(function* calling() {
        const cmd = ['gh', 'api', '--hostname', repo.host, '--method', method, `repos/${repo.name}/${path}`];
        const ran = yield* body === undefined
          ? runner.run(cmd)
          : runner.run([...cmd, '--input', '-'], JSON.stringify(body));
        return yield* Effect.try({
          try: () => {
            const json: unknown = JSON.parse(ran.stdout || 'null');
            if (ran.code === 0) return shape.parse(json);
            const status = Number(/HTTP (\d{3})/.exec(ran.stderr)?.[1]) || undefined;
            const said = z.object({ message: z.string() }).safeParse(json).data?.message ?? ran.stderr.trim();
            throw new PrStackFailed({ why: said, ...(status === undefined ? {} : { status }) });
          },
          catch: (error) => (error instanceof PrStackFailed ? error : new PrStackFailed({ why: String(error) })),
        });
      });

    const Pulls = z.array(Pull);
    return {
      pull: (repo, number) => call(repo, Pull, `pulls/${number}`),
      open: (repo) =>
        Effect.gen(function* listing() {
          const all: Pull[] = [];
          for (let page = 1; page <= 3; page++) {
            const batch = yield* call(repo, Pulls, `pulls?state=open&per_page=100&page=${page}`);
            all.push(...batch);
            if (batch.length < 100) break;
          }
          return all;
        }),
      closed: (repo) => call(repo, Pulls, 'pulls?state=closed&sort=updated&direction=desc&per_page=100'),
      ofBranch: (repo, branch) => {
        const head = encodeURIComponent(`${repo.name.split('/')[0]}:${branch}`);
        return Effect.map(call(repo, Pulls, `pulls?state=open&head=${head}`), (pulls) => pulls[0]);
      },
      stackOf: (repo, number) =>
        Effect.map(call(repo, z.array(Stack), `stacks?pull_request=${number}`), (stacks) => stacks[0]),
      retarget: (repo, number, base) => Effect.asVoid(call(repo, z.unknown(), `pulls/${number}`, 'PATCH', { base })),
      createStack: (repo, numbers) =>
        Effect.asVoid(call(repo, z.unknown(), 'stacks', 'POST', { pull_requests: numbers })),
      growStack: (repo, stack, numbers) =>
        Effect.asVoid(call(repo, z.unknown(), `stacks/${stack}/add`, 'POST', { pull_requests: numbers })),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PrStacksRunClient.layer));
}
