import { expect, test } from 'bun:test';
import { networkError, onlineOf } from '#packages/platform/src/io/online.ts';

const up = (): Promise<void> => Promise.resolve();
const down = (): Promise<void> => Promise.reject(new Error('getaddrinfo EAI_AGAIN'));

test('a call that got no answer is a network error, also as a cause or as text', () => {
  for (const said of [
    'getaddrinfo EAI_AGAIN api.github.com',
    'error connecting to api.github.com',
    'API Error: Connection dropped (ECONNRESET). Check the gateway, then try again.',
    'dial tcp: lookup api.example.com on 127.0.0.11:53: no such host',
    'TimeoutError: The operation timed out.',
  ]) {
    expect(networkError(said)).toBe(true);
    expect(networkError(new Error(said))).toBe(true);
    expect(networkError(new Error('it failed', { cause: new Error(said) }))).toBe(true);
  }
  expect(networkError(Object.assign(new Error('no'), { code: 'ENOTFOUND' }))).toBe(true);
});

test('an answer that says no is not a network error', () => {
  for (const said of ['channel_not_found', 'the PR is closed', 'HTTP 404', undefined, null]) {
    expect(networkError(said)).toBe(false);
  }
});

test('one host that answers is enough to be online', async () => {
  const net = onlineOf(['a', 'b'], (host) => (host === 'b' ? up() : down()));
  expect(await net.online()).toBe(true);
  expect(await net.offline(new Error('ECONNRESET'))).toBe(false);
});

test('offline only for a network error while no host answers', async () => {
  const net = onlineOf(['a', 'b'], down);
  expect(await net.offline(new Error('ECONNRESET'))).toBe(true);
  expect(await net.offline(new Error('channel_not_found'))).toBe(false);
});

test("our own services saying they can't get through count while nothing answers", async () => {
  const net = onlineOf(['a'], down);
  for (const said of [
    'team-slack is not live yet',
    'the channel is offline; try again once it is live',
    'Linear is not answering right now.',
    'the push service is unreachable',
  ]) {
    expect(await net.offline(new Error(said))).toBe(true);
  }
});

test('it says since when the internet is down, and nothing once it is back', async () => {
  let now = 1_000;
  let is = down;
  const net = onlineOf(
    ['a'],
    () => is(),
    () => now,
  );
  expect(await net.offlineSince()).toBe(1_000);
  now = 61_000;
  expect(await net.offlineSince()).toBe(1_000);
  is = up;
  now = 122_000;
  expect(await net.offlineSince()).toBeNull();
});

test('a burst of failures asks once, and a later one asks again', async () => {
  let asked = 0;
  let now = 0;
  const net = onlineOf(
    ['a'],
    () => (asked++ ? up() : down()),
    () => now,
  );
  expect(await Promise.all([net.online(), net.online()])).toEqual([false, false]);
  expect(asked).toBe(1);
  now = 6_000;
  expect(await net.online()).toBe(true);
});
