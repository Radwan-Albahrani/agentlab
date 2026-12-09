import { expect, test } from 'bun:test';
import { checksOf, pulls } from '#backend/src/features/github/index.ts';

test("gh's checks as one: a failure of any kind wins, then anything not passed yet", () => {
  expect(checksOf([])).toBe('');
  expect(checksOf(undefined)).toBe('');
  expect(checksOf([{ conclusion: 'SUCCESS' }, { conclusion: 'SKIPPED' }, { state: 'SUCCESS' }])).toBe('passing');
  expect(checksOf([{ conclusion: 'SUCCESS' }, { conclusion: '', status: 'IN_PROGRESS' }])).toBe('running');
  expect(checksOf([{ state: 'PENDING' }, { conclusion: 'ACTION_REQUIRED' }])).toBe('failing');
  expect(checksOf([{ conclusion: 'STARTUP_FAILURE' }])).toBe('failing');
  expect(checksOf([{ conclusion: 'STALE' }])).toBe('running'); // one it doesn't know never passes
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
