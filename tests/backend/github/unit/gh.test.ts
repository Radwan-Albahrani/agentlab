import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import { checksOf, failedChecks, pullState, pulls } from '#backend/src/features/github/index.ts';

test("gh's checks as one: a failure of any kind wins, then anything not passed yet", () => {
  expect(checksOf([])).toBe('');
  expect(checksOf(undefined)).toBe('');
  expect(checksOf([{ conclusion: 'SUCCESS' }, { conclusion: 'SKIPPED' }, { state: 'SUCCESS' }])).toBe('passing');
  expect(checksOf([{ conclusion: 'SUCCESS' }, { conclusion: '', status: 'IN_PROGRESS' }])).toBe('running');
  expect(checksOf([{ state: 'PENDING' }, { conclusion: 'ACTION_REQUIRED' }])).toBe('failing');
  expect(checksOf([{ conclusion: 'STARTUP_FAILURE' }])).toBe('failing');
  expect(checksOf([{ conclusion: 'STALE' }])).toBe('running'); // one it doesn't know never passes
});

test('the failed checks are named with where their log is: a check run by its name, a status by its context', () => {
  expect(
    failedChecks([
      { name: 'test', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/api/actions/runs/9/job/1' },
      { name: 'lint', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/acme/api/actions/runs/9/job/2' },
      { context: 'ci/build', state: 'ERROR', targetUrl: 'https://ci.example/b/3' },
    ]),
  ).toEqual([
    { name: 'test', url: 'https://github.com/acme/api/actions/runs/9/job/1' },
    { name: 'ci/build', url: 'https://ci.example/b/3' },
  ]);
  expect(failedChecks(undefined)).toEqual([]);
});

test('a merge only takes the head that was checked', () => {
  expect(pulls.merge({ repo: 'acme/api', number: 7 }, 'h1')).toEqual([
    'pr',
    'merge',
    '7',
    '-R',
    'acme/api',
    '--squash',
    '--match-head-commit',
    'h1',
  ]);
});

// A check run as gh's rollup gives it, of workflow run `run`.
const check = (workflowName: string, name: string, conclusion: string, run: number, startedAt: string) => ({
  workflowName,
  name,
  conclusion,
  status: conclusion ? 'COMPLETED' : 'QUEUED',
  startedAt,
  detailsUrl: `https://github.com/acme/api/actions/runs/${run}/job/${run}1`,
});

test('each check counts by its newest run, and one replaced by a later run is not a failure', () => {
  const early = '2026-01-01T10:00:00Z';
  const late = '2026-01-01T11:00:00Z';
  const rollup = [
    check('CI', 'draft-check', 'FAILURE', 1, early),
    check('CI', 'draft-check', 'SUCCESS', 2, late),
    check('CI', 'build', 'CANCELLED', 1, early), // its later run has not made this job yet
    check('CI', 'lint', 'SUCCESS', 2, late),
    check('Gate', 'lint', 'FAILURE', 3, early), // another workflow's check of the same name
  ];
  expect(failedChecks(rollup)).toEqual([
    { name: 'lint', url: 'https://github.com/acme/api/actions/runs/3/job/31', workflow: 'Gate' },
  ]);
  // a queued run has no start yet, and still replaces the cancelled one
  const queued = check('CI', 'build', '', 2, '0001-01-01T00:00:00Z');
  expect(checksOf([check('CI', 'build', 'CANCELLED', 1, early), queued])).toBe('running');
  // cancelled with nothing later of its workflow, or only a skipped run: still failed
  expect(checksOf([check('CI', 'build', 'CANCELLED', 1, early)])).toBe('failing');
  expect(checksOf([check('CI', 'build', 'CANCELLED', 1, early), check('CI', 'other', 'SKIPPED', 2, late)])).toBe(
    'failing',
  );
});

test("a pull request's state from gh: its checks as one, its files, its head; nothing when gh refuses", async () => {
  const view = JSON.stringify({
    state: 'OPEN',
    statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    files: [{ path: 'a.ts' }, { path: 'b.ts' }],
    isDraft: true,
    headRefOid: 'h1',
  });
  const asked: string[][] = [];
  const answer = (code: number, out: string) => (argv: string[]) => {
    asked.push(argv);
    return Effect.succeed({ code, out });
  };
  const pr = { repo: 'acme/api', number: 7 };
  expect(await Effect.runPromise(pullState(answer(0, view), pr))).toEqual({
    state: 'OPEN',
    ci: 'passing',
    files: ['a.ts', 'b.ts'],
    draft: true,
    head: 'h1',
    failing: [],
  });
  expect(asked[0]?.slice(0, 3)).toEqual(['pr', 'view', '7']);
  expect(await Effect.runPromise(pullState(answer(1, view), pr))).toBeUndefined();
  expect(await Effect.runPromise(pullState(answer(0, 'not json'), pr))).toBeUndefined();
});
