// The companion's API answers the hub alone: its calls carry the key agentctl wrote into the companion's secrets.
import '#tests/backend/support/companion/env.ts';
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HUB_KEY_FILE } from '@agentlab/core/hub-companion';
import { build, fromHub } from '#backend/src/entry/companion/api.ts';
import * as asks from '#backend/src/entry/companion/asks.ts';
import { SECRETS } from '#backend/src/entry/companion/config.ts';

const KEY = join(SECRETS, HUB_KEY_FILE);

afterEach(() => {
  mock.restore();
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

test('a call that fails unexpectedly is logged with its route before the 500', async () => {
  writeFileSync(KEY, 'k'.repeat(64));
  const lines: string[] = [];
  const write = spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  spyOn(asks, 'take').mockRejectedValue(new Error('redis went away'));
  const app = build();
  const res = await app.inject({
    method: 'POST',
    url: '/api/hub/ask',
    headers: { authorization: `Bearer ${'k'.repeat(64)}` },
    payload: { id: 'x', ask: { type: 'pulls' } },
  });
  write.mockRestore();
  expect(res.statusCode).toBe(500);
  expect(res.json()).toEqual({ error: 'internal error' });
  expect(lines.join('')).toContain('POST /api/hub/ask failed:');
  expect(lines.join('')).toContain('redis went away');
  await app.close();
});

test('without a key nothing gets in, not even an empty one', () => {
  expect(fromHub('Bearer ')).toBe(false);
  expect(fromHub('')).toBe(false);
});

test("a hub ask's job id is one BullMQ takes: the hub's own ids are whole numbers, which it refuses", () => {
  for (const id of ['7', '1796893877192', 'a:b', 'hold:omar:decision']) {
    const job = asks.jobId(id);
    expect(job).not.toMatch(/^\d+$/);
    expect(job).not.toContain(':');
  }
  expect(asks.jobId('7')).toBe(asks.jobId('7')); // the same ask sent again is the same job
  expect(asks.jobId('7')).not.toBe(asks.jobId('8'));
});
