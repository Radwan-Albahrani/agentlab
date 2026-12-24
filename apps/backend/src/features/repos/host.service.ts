// The agent as the service takes it: its `gh` sign-in, its workspace and its T3.
import { existsSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import type { Queue } from 'bullmq';
import { add } from '@agentlab/platform/queue';
import { errorText } from '@agentlab/platform/utils/text';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { ReposQueue } from '@/core/queue.ts';
import { safeJobId } from '@/core/utils/ids.ts';
import { QaKitsService } from '@/features/qa-kits/index.ts';
import { SignInsService } from '@/features/sign-ins/index.ts';
import { WorkspaceService } from '@/features/workspace/index.ts';
import { RepoFailed } from './errors.ts';
import { addRepo } from './utils/defs.ts';
import type { ReposHost, Reachable } from './utils/deps.ts';

const LIST_TIMEOUT_MS = 2 * MINUTE_MS;
const CLONE_TIMEOUT_MS = 30 * MINUTE_MS;

const lastLine = (text: string): string => text.trim().split('\n').at(-1) ?? '';

export class ReposHostService extends Context.Service<ReposHostService, ReposHost>()(
  'agentlab/repos/ReposHostService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const queue: Queue = yield* ReposQueue;
      const { signIns } = yield* SignInsService;
      const workspace = yield* WorkspaceService;
      const kits = yield* QaKitsService;
      const root = ctx.env.workspace;

      const io = <A>(work: () => Promise<A>) =>
        Effect.tryPromise({ try: work, catch: (e) => new RepoFailed({ message: errorText(e) }) });
      const gh = (args: readonly string[], timeoutMs: number) => io(() => ctx.sh.exec(['gh', ...args], { timeoutMs }));

      const reachable = Effect.gen(function* reachable() {
        const r = yield* gh(
          ['api', '--paginate', 'user/repos?per_page=100&sort=pushed', '--jq', '.[] | [.full_name, .private] | @tsv'],
          LIST_TIMEOUT_MS,
        );
        if (r.code !== 0) return yield* new RepoFailed({ message: `GitHub did not list them: ${lastLine(r.stderr)}` });
        return r.stdout.split('\n').flatMap((line): Reachable[] => {
          const [repo = '', hidden] = line.split('\t');
          return repo ? [{ repo, private: hidden === 'true' }] : [];
        });
      });

      // cloned beside it first: a clone cut off never leaves half a repository under its name
      const clone = (repo: string, folder: string) =>
        Effect.gen(function* clone() {
          const part = join(root, `.adding-${folder}`);
          const clear = io(() => rm(part, { recursive: true, force: true }));
          yield* clear;
          const r = yield* gh(['repo', 'clone', repo, part], CLONE_TIMEOUT_MS);
          if (r.code !== 0) {
            yield* clear;
            return yield* new RepoFailed({ message: lastLine(r.stderr) || 'The clone did not finish.' });
          }
          yield* io(() => rename(part, join(root, folder)));
        });

      return {
        github: Effect.promise(async () => (await signIns.status('github')).signedIn),
        reachable,
        workspaceRepos: workspace.repos,
        projects: Effect.map(kits.list, (k) => k.repos),
        clone,
        taken: (folder: string) => existsSync(join(root, folder)),
        addProject: (folder: string) =>
          ctx.t3
            .client()
            .addProject(folder, join(root, folder))
            .pipe(Effect.mapError((e) => new RepoFailed({ message: errorText(e) }))),
        enqueue: (repo: string) =>
          Effect.promise(() => add(queue, addRepo, { repo }, { jobId: `add-${safeJobId(repo.toLowerCase())}` })),
        now: () => ctx.now(),
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
