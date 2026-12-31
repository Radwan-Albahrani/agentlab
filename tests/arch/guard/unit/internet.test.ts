import { spyOn, test, expect } from 'bun:test';
import * as net from 'node:net';
import * as internet from '@agentlab/platform/io/online';

test('a test never asks the real internet whether it is up: it is', async () => {
  const connect = spyOn(net, 'connect');
  expect(await internet.online()).toBe(true);
  expect(await internet.offline(new Error('fetch failed'))).toBe(false);
  expect(await internet.offlineSince()).toBeNull();
  expect(connect).not.toHaveBeenCalled();
});
