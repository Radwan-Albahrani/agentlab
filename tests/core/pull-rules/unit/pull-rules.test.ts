import { expect, test } from 'bun:test';
import { prLinks, prRef, prUrl } from '../../../../packages/core/src/pull-rules.ts';

test('a PR as a link or owner/repo#N', () => {
  expect(prRef('see https://github.com/acme/api/pull/12')).toEqual({ repo: 'acme/api', number: 12 });
  expect(prRef(' acme/api#7 ')).toEqual({ repo: 'acme/api', number: 7 });
  expect(prRef('acme/api#7 and more')).toBeUndefined();
  expect(prLinks('github.com/a/b/pull/1, github.com/a/b/pull/1')).toHaveLength(2);
});

test('a PR link is built and read back as the same PR', () => {
  const pr = { repo: 'acme/api', number: 12 };
  expect(prUrl(pr)).toBe('https://github.com/acme/api/pull/12');
  expect(prRef(prUrl(pr))).toEqual(pr);
});
