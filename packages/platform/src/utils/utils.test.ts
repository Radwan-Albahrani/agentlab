import { expect, test } from 'bun:test';
import { backoffMs } from './backoff.ts';
import { prLinks, prRef } from './github-ref.ts';
import { errorText, escapeRegExp, namesWord } from './text.ts';
import { stamp } from './time.ts';

test('errorText reads an error, a plain value and an object', () => {
  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;
  expect(errorText(new Error('boom'))).toBe('boom');
  expect(errorText('refused')).toBe('refused');
  expect(errorText(3)).toBe('3');
  expect(errorText({ code: 1 })).toBe('{"code":1}');
  expect(errorText(cycle)).toBe('an object that refers to itself');
});

test('escapeRegExp matches literally, also under the u flag', () => {
  expect(new RegExp(`^${escapeRegExp('/my-bot.x')}$`, 'iu').test('/MY-BOT.X')).toBe(true);
  expect(new RegExp(`^${escapeRegExp('a+b')}$`).test('aab')).toBe(false);
});

test('namesWord takes a whole word only', () => {
  expect(namesWord('api', 'fix the api please')).toBe(true);
  expect(namesWord('api', 'fix the api-gateway')).toBe(false);
  expect(namesWord('api', 'the API', { ignoreCase: true })).toBe(true);
});

test('a PR as a link or owner/repo#N', () => {
  expect(prRef('see https://github.com/acme/api/pull/12')).toEqual({ repo: 'acme/api', number: 12 });
  expect(prRef(' acme/api#7 ')).toEqual({ repo: 'acme/api', number: 7 });
  expect(prRef('acme/api#7 and more')).toBeUndefined();
  expect(prLinks('github.com/a/b/pull/1, github.com/a/b/pull/1')).toHaveLength(2);
});

test('backoff doubles from its base up to its cap', () => {
  expect([1, 2, 3, 9, 1000].map((n) => backoffMs(n, { baseMs: 1000, capMs: 60_000 }))).toEqual([
    1000, 2000, 4000, 60_000, 60_000,
  ]);
});

test('stamp writes epoch seconds as ISO time', () => {
  expect(stamp(0)).toBe('1970-01-01T00:00:00.000Z');
});
