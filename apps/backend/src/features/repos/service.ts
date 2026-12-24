// Adding repositories: what the GitHub sign-in reaches, and each one picked cloned into the workspace and made a T3
// project by a job. Every step looks at what is there first, so asking twice or carrying on after a restart is safe.
import { Context, Effect, Layer } from 'effect';
import { REVIEWS_TO_LEARN, type AgentFirstDay, type AgentRepos, type AgentRepo } from '@agentlab/core/first-day';
import { errorText } from '@agentlab/platform/utils/text';
import { RepoFailed } from './errors.ts';
import { ReposHostService } from './host.service.ts';
import { ReposRepository } from './repository.ts';
import type { ReposHost } from './utils/deps.ts';

const TAKEN = 'A folder with that name is already in your workspace.';
const SIGN_IN = 'Sign in to GitHub first.';

type Rows = Context.Service.Shape<typeof ReposRepository>;

export class ReposService extends Context.Service<
  ReposService,
  {
    readonly firstDay: Effect.Effect<AgentFirstDay>;
    readonly list: Effect.Effect<AgentRepos>;
    // '' when each is on its way or already a project, else why not
    readonly add: (repos: readonly string[]) => Effect.Effect<string>;
    readonly run: (repo: string) => Effect.Effect<void>; // the job
    readonly resume: Effect.Effect<void>; // unfinished ones get their job again after a restart
  }
>()('agentlab/repos/ReposService') {
  static make(rows: Rows, host: ReposHost): Context.Service.Shape<typeof ReposService> {
    const unfinished = (state: string) => state === 'queued' || state === 'cloning';
    const lower = (repo: string) => repo.toLowerCase();

    const projectNames = Effect.map(host.projects, (kits) => new Set(kits.map((k) => lower(k.repo))));

    const cloning = new Set<string>(); // folders a clone running now will take

    // the repository's folder: where it is already cloned, else a free name, cloned there
    const folderOf = (repo: string) =>
      Effect.gen(function* folderOf() {
        const there = (yield* host.workspaceRepos).find((r) => lower(r.github) === lower(repo));
        if (there) return there.folder;
        const [owner = '', name = ''] = repo.split('/');
        const free = (f: string) => !host.taken(f) && !cloning.has(f);
        const folder = [...(name.startsWith('.') ? [] : [name]), `${owner}-${name}`].find(free);
        if (!folder) return yield* new RepoFailed({ message: TAKEN });
        cloning.add(folder);
        yield* host.clone(repo, folder).pipe(Effect.ensuring(Effect.sync(() => cloning.delete(folder))));
        return folder;
      });

    const run = (repo: string) =>
      Effect.gen(function* run() {
        yield* rows.set(repo, { state: 'cloning', why: '' });
        const folder = yield* folderOf(repo);
        if (!(yield* projectNames).has(lower(repo))) yield* host.addProject(folder);
        yield* rows.set(repo, { state: 'done', why: '' });
      }).pipe(Effect.catch((error) => rows.set(repo, { state: 'failed', why: errorText(error).slice(0, 200) })));

    const add = (asked: readonly string[]) =>
      Effect.gen(function* add() {
        if (!(yield* host.github)) return SIGN_IN;
        const projects = yield* projectNames;
        const known = yield* rows.all();
        for (const repo of new Set(asked)) {
          const row = known.find((r) => lower(r.repo) === lower(repo));
          const name = row?.repo ?? repo;
          const done = projects.has(lower(repo));
          if (!row || !unfinished(row.state))
            yield* rows.put({ repo: name, state: done ? 'done' : 'queued', why: '', atMs: host.now() });
          if (!done) yield* host.enqueue(name);
        }
        return '';
      });

    const list = Effect.gen(function* list() {
      if (!(yield* host.github)) return { github: false, repos: [], why: '' };
      const [reached, why] = yield* host.reachable.pipe(
        Effect.map((r) => [r, ''] as const),
        Effect.catch((error) => Effect.succeed([[], errorText(error).slice(0, 200)] as const)),
      );
      const projects = yield* projectNames;
      const cloned = new Set((yield* host.workspaceRepos).map((r) => lower(r.github)));
      const adding = new Map((yield* rows.all()).map((r) => [lower(r.repo), r.state]));
      const stateOf = (repo: string): AgentRepo['state'] => {
        const row = adding.get(repo);
        if (row && row !== 'done') return row;
        if (projects.has(repo)) return 'done';
        return cloned.has(repo) ? 'cloned' : 'none';
      };
      return { github: true, repos: reached.map((r) => ({ ...r, state: stateOf(lower(r.repo)) })), why };
    });

    return {
      list,
      add,
      run,
      firstDay: Effect.gen(function* firstDay() {
        const kits = yield* host.projects;
        return {
          github: yield* host.github,
          projects: kits.length,
          adding: (yield* rows.all()).map(({ repo, state, why }) => ({ repo, state, why })),
          kits: kits
            .filter((k) => !k.kit && k.reviews >= REVIEWS_TO_LEARN)
            .toSorted((a, b) => b.reviews - a.reviews)
            .map((k) => ({
              repo: k.repo,
              reviews: k.reviews,
              making: k.run?.state === 'making',
              why: k.run?.state === 'failed' ? k.run.why : '',
            })),
        };
      }),
      resume: Effect.gen(function* resume() {
        for (const row of yield* rows.all()) if (unfinished(row.state)) yield* host.enqueue(row.repo);
      }),
    };
  }

  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* layer() {
      return ReposService.make(yield* ReposRepository, yield* ReposHostService);
    }),
  );
}
