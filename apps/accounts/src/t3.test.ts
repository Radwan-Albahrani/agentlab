import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeThreads } from './db/t3-fixture.ts';
import { appIds } from './t3.ts';
import { testCtx } from './testing.ts';

describe("the T3 app's ids", () => {
  test("none before T3 has run, then its environment and the owner's newest chat", () => {
    const ctx = testCtx();
    expect(appIds(ctx)).toEqual({ environment: '', newest: '' });
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    writeFileSync(join(ctx.paths.t3Home, 'userdata', 'environment-id'), 'env-1\n');
    writeThreads(ctx.paths.t3Db, [
      { id: 'mine', updated: '2026-12-01T10:00:00.000Z', deleted: null, createdBy: 'user' },
      { id: 'worker', updated: '2026-12-02T10:00:00.000Z', deleted: null, createdBy: 'mcp' },
      { id: 'gone', updated: '2026-12-03T10:00:00.000Z', deleted: '2026-12-03', createdBy: 'user' },
    ]);
    expect(appIds(ctx)).toEqual({ environment: 'env-1', newest: 'mine' });
  });
});
