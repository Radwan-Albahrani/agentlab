import { expect, test } from 'bun:test';
import { omit, redact, sortLists } from './normalize.ts';

const answer = {
  at: '2026-12-03T10:00:00Z',
  jobs: [
    { id: 'b', at: 2 },
    { id: 'a', at: 1 },
  ],
};

test('redact replaces the values at the paths that exist, and nothing else', () => {
  expect(redact(answer, ['at', 'jobs[*].at', 'missing'])).toEqual({
    at: '<redacted>',
    jobs: [
      { id: 'b', at: '<redacted>' },
      { id: 'a', at: '<redacted>' },
    ],
  });
  expect(answer.at).toBe('2026-12-03T10:00:00Z');
});

test('sortLists orders the arrays at the paths by a field or by their JSON', () => {
  expect(sortLists(answer, ['jobs'], 'id')).toEqual({ ...answer, jobs: [answer.jobs[1], answer.jobs[0]] });
  expect(sortLists({ x: [3, 1, 2] }, ['x'])).toEqual({ x: [1, 2, 3] });
});

test('omit leaves the paths out', () => {
  expect(omit(answer, ['jobs[*].at', 'at'])).toEqual({ jobs: [{ id: 'b' }, { id: 'a' }] });
  expect(omit({ list: [1, 2, 3] }, ['list[1]'])).toEqual({ list: [1, 3] });
});
