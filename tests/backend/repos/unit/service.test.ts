// Adding repositories over a real runs.db with a fake GitHub, workspace and T3: cloning and making a project once,
// failures and Retry, asking twice, what a restart finds, and what the picker shows of each.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Effect } from 'effect';
import type { QaKit } from '@agentlab/core/qa-kits';
import { Database, MIGRATIONS, openDatabase, type Opened } from '#backend/src/core/database.ts';
import { RepoFailed, ReposRepository, ReposService, type ReposHost } from '#backend/src/features/repos/index.ts';

interface World {
  github: boolean;
  folders: Map<string, string>; // workspace folder -> its GitHub owner/name
  projects: string[]; // owner/name of each T3 project
  reviews: number;
  fails: string; // why clones fail ('' they don't)
  cloned: string[];
  queued: string[];
  opened: Opened;
}

let w: World;

beforeEach(() => {
  w = {
    github: true,
    folders: new Map(),
    projects: [],
    reviews: 0,
    fails: '',
    cloned: [],
    queued: [],
    opened: openDatabase(':memory:', MIGRATIONS.accounts),
  };
});

afterEach(() => {
  w.opened.close();
});

const kit = (repo: string): QaKit => ({ repo, reviews: w.reviews, kit: null, run: null });

// A service as a fresh start of the app makes it: only runs.db, the workspace and T3 are kept.
const service = () => {
  const host: ReposHost = {
    github: Effect.sync(() => w.github),
    reachable: Effect.succeed([
      { repo: 'acme/web', private: true },
      { repo: 'acme/api', private: false },
    ]),
    workspaceRepos: Effect.sync(() => [...w.folders].map(([folder, github]) => ({ folder, github }))),
    projects: Effect.sync(() => w.projects.map(kit)),
    clone: (repo, folder) =>
      Effect.gen(function* clone() {
        yield* Effect.sleep(1); // a clone takes a while: others run meanwhile
        if (w.fails) return yield* new RepoFailed({ message: w.fails });
        w.cloned.push(folder);
        w.folders.set(folder, repo);
      }),
    taken: (folder) => w.folders.has(folder),
    addProject: (folder) =>
      Effect.sync(() => {
        w.projects.push(w.folders.get(folder) ?? '');
      }),
    enqueue: (repo) =>
      Effect.sync(() => {
        w.queued.push(repo);
      }),
    now: () => 1_800_000_000_000,
  };
  const rows = Effect.runSync(ReposRepository.make.pipe(Effect.provideService(Database, w.opened.db)));
  return ReposService.make(rows, host);
};

const run = <A>(work: Effect.Effect<A>) => Effect.runPromise(work);
const states = async () => (await run(service().firstDay)).adding.map((r) => [r.repo, r.state, r.why]);

test('a picked repository is cloned and made a project, once however often it is asked or run', async () => {
  expect(await run(service().add(['acme/web']))).toBe('');
  expect(await states()).toEqual([['acme/web', 'queued', '']]);
  await run(service().run('acme/web'));
  await run(service().run('acme/web'));
  expect(await run(service().add(['acme/web']))).toBe('');
  expect(w.cloned).toEqual(['web']);
  expect(w.projects).toEqual(['acme/web']);
  expect(w.queued).toEqual(['acme/web']);
  expect(await states()).toEqual([['acme/web', 'done', '']]);
});

test('one already cloned only becomes a project, and a taken name gets the owner’s', async () => {
  w.folders.set('checkout', 'acme/web').set('api', 'other/api');
  await run(service().add(['acme/web', 'acme/api']));
  await run(service().run('acme/web'));
  await run(service().run('acme/api'));
  expect(w.cloned).toEqual(['acme-api']);
  expect(w.projects).toEqual(['acme/web', 'acme/api']);
});

test('two of one name cloned at once get a folder each', async () => {
  const one = service();
  await run(one.add(['acme/web', 'other/web']));
  await run(Effect.all([one.run('acme/web'), one.run('other/web')], { concurrency: 2 }));
  expect(w.cloned.toSorted()).toEqual(['other-web', 'web']);
});

test('a failure says why, and Retry tries again', async () => {
  w.fails = 'Repository not found';
  await run(service().add(['acme/web']));
  await run(service().run('acme/web'));
  expect(await states()).toEqual([['acme/web', 'failed', 'Repository not found']]);
  w.fails = '';
  await run(service().add(['acme/web']));
  expect(await states()).toEqual([['acme/web', 'queued', '']]);
  await run(service().run('acme/web'));
  expect(await states()).toEqual([['acme/web', 'done', '']]);
});

test('after a restart, what was not finished gets its job again', async () => {
  await run(service().add(['acme/web', 'acme/api']));
  await run(service().run('acme/web'));
  w.queued = [];
  await run(service().resume);
  expect(w.queued).toEqual(['acme/api']);
});

test('the picker shows what each is, and signed out there is nothing to pick', async () => {
  w.folders.set('api', 'acme/api');
  expect((await run(service().list)).repos.map((r) => [r.repo, r.state])).toEqual([
    ['acme/web', 'none'],
    ['acme/api', 'cloned'],
  ]);
  w.projects = ['Acme/API'];
  await run(service().add(['acme/web']));
  expect((await run(service().list)).repos.map((r) => r.state)).toEqual(['queued', 'done']);
  w.github = false;
  expect(await run(service().list)).toEqual({ github: false, repos: [], why: '' });
  expect(await run(service().add(['acme/web']))).toBe('Sign in to GitHub first.');
});

test('a QA kit is offered only once there are reviews enough to learn from', async () => {
  w.projects = ['acme/web'];
  w.reviews = 2;
  expect((await run(service().firstDay)).kits).toEqual([]);
  w.reviews = 3;
  expect((await run(service().firstDay)).kits).toEqual([{ repo: 'acme/web', reviews: 3, making: false, why: '' }]);
});
