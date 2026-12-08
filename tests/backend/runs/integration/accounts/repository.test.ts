import { afterEach, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { runs } from '#backend/src/accounts/db/index.ts';
import { RunsRepository } from '#backend/src/features/runs/accounts/index.ts';
import { Database, MIGRATIONS, openDatabase, type Db } from '#backend/src/utils/database.ts';

let open: { db: Db; close: () => void } | undefined;
afterEach(() => {
  open?.close();
  open = undefined;
});

function repo(): { db: Db; run: <A>(f: (r: RunsRepository['Service']) => Effect.Effect<A>) => A } {
  open = openDatabase(':memory:', MIGRATIONS.accounts);
  const { db } = open;
  const layer = RunsRepository.layer.pipe(Layer.provide(Database.layer(db)));
  return { db, run: (f) => Effect.runSync(RunsRepository.pipe(Effect.flatMap(f), Effect.provide(layer))) };
}

const issue = (id: string | null, identifier: string, board = 'b1') => ({
  issue: { id, identifier, board: { id: board } },
});

test('a run is read by the issue, board and chat of its own JSON, and its stage is its snapshot', () => {
  const { db, run } = repo();
  const put = (runId: string, stage: string, dispatch: object, facts: object, updatedMs: number) =>
    db.insert(runs).values({ runId, dispatch, saved: { stage }, facts, updatedMs }).run();
  put('a', 'merged', issue('i1', 'ENG-1'), { thread: 't-a', project: 'app' }, 1);
  put('b', 'working', issue('i1', 'ENG-2'), { thread: 't-b', project: 'web' }, 2);
  put('c', 'working', issue('i2', 'ENG-3'), { thread: 't-c' }, 3);
  put('old', 'stopped', issue(null, 'ENG-9'), { thread: 't-old' }, 4);

  expect(run((r) => r.stageOf('b'))).toBe('working');
  expect(run((r) => r.stageOf('nobody'))).toBeUndefined();
  // Docket names an issue's runs: the run itself and the ones it lists
  const named = run((r) => r.ofIssue('b', { id: 'i1', board: 'b1', identifier: 'ENG-2' }, ['a']));
  expect(named.map((x) => x.runId)).toEqual(['b', 'a']);
  // a Docket before ids is matched by board and identifier
  const byName = run((r) => r.ofIssue('x', { id: undefined, board: 'b1', identifier: 'ENG-9' }, []));
  expect(byName.map((x) => x.runId)).toEqual(['old']);
  expect(run((r) => r.threadReused('x', 't-b'))).toBe(true);
  expect(run((r) => r.threadReused('b', 't-b'))).toBe(false); // its own chat
  expect(run((r) => r.threadReused('x', 't-a'))).toBe(false); // a merged run is over
  expect(run((r) => r.going()).toSorted()).toEqual(['b', 'c']);
  expect(run((r) => r.projectsOnBoard('c', 'b1'))).toEqual(['web', 'app']);
  const newest = run((r) => r.newestPerIssue());
  expect(newest.map((x) => x.runId)).toEqual(['old', 'c', 'b']);
});
