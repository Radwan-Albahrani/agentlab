// The companion's API answers the hub alone: its calls carry the key agentctl wrote into the companion's secrets.
import './env.ts';
import { afterEach, expect, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HUB_KEY_FILE } from '@agentlab/contracts/hub-companion';
import { build, fromHub } from '../src/api.ts';
import { SECRETS } from '../src/config.ts';

const KEY = join(SECRETS, HUB_KEY_FILE);

afterEach(() => {
  rmSync(KEY, { force: true });
});

test("only the hub's key opens the API; /health is open to all", async () => {
  writeFileSync(KEY, 'k'.repeat(64));
  const app = build();
  expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
  const asked = { method: 'POST' as const, url: '/api/hub/ask', payload: { id: 'x', ask: { type: 'pulls' } } };
  expect((await app.inject(asked)).statusCode).toBe(401);
  expect((await app.inject({ ...asked, headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
  expect(fromHub(`Bearer ${'k'.repeat(64)}`)).toBe(true);
  await app.close();
});

test('without a key nothing gets in, not even an empty one', () => {
  expect(fromHub('Bearer ')).toBe(false);
  expect(fromHub('')).toBe(false);
});
