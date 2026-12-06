import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeMessages, writeRuns, writeThreads } from './db/t3-fixture.ts';
import { appIds, chatActivity, chatRuns, dispatchCommand, interrupt, t3Socket } from './t3.ts';
import { fakeT3Mcp, t3Sessions, testCtx } from './testing.ts';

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

describe("a chat's runs as T3's database shows them", () => {
  test("its runs and its workers' still going, with their status, and its own newest run's status", () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    writeThreads(ctx.paths.t3Db, [
      { id: 'lead', updated: '2026-12-01T10:00:00.000Z', deleted: null, createdBy: 'user' },
      { id: 'other', updated: '2026-12-01T10:00:00.000Z', deleted: null, createdBy: 'user' },
    ]);
    const at = '2026-12-01T11:00:00.000Z';
    const runs = (status: string) => [
      { id: 'r1', thread: 'lead', status: 'completed', requested: '2026-12-01T10:00:00.000Z', completed: at },
      { id: 'r2', thread: 'lead', status, requested: at, completed: null },
      { id: 'r3', thread: 'kid', status, requested: at, completed: null },
      { id: 'r4', thread: 'other', status: 'running', requested: at, completed: null },
    ];
    writeRuns(ctx.paths.t3Db, runs('running'), [['kid', 'lead']]);
    expect(chatRuns(ctx, 'lead')).toEqual({
      going: [
        { thread: 'lead', status: 'running' },
        { thread: 'kid', status: 'running' },
      ],
      last: 'running',
    });
    writeRuns(ctx.paths.t3Db, runs('interrupted'));
    expect(chatRuns(ctx, 'lead')).toEqual({ going: [], last: 'interrupted' });
    expect(chatRuns(ctx, 'none')).toEqual({ going: [], last: '' });
  });

  test("its last activity: its own or a worker's change, run or message, whichever is newest", () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    const s = (iso: string) => Date.parse(iso) / 1000;
    writeThreads(ctx.paths.t3Db, [
      { id: 'lead', updated: '2026-12-01T10:00:00.000Z', deleted: null, createdBy: 'user' },
    ]);
    writeRuns(ctx.paths.t3Db, []);
    writeMessages(ctx.paths.t3Db, []);
    expect(chatActivity(ctx, 'none')).toBe(0);
    expect(chatActivity(ctx, 'lead')).toBe(s('2026-12-01T10:00:00.000Z'));
    const run = { id: 'r1', thread: 'kid', status: 'running', requested: '2026-12-01T11:00:00.000Z', completed: null };
    writeRuns(ctx.paths.t3Db, [run], [['kid', 'lead']]);
    expect(chatActivity(ctx, 'lead')).toBe(s('2026-12-01T11:00:00.000Z'));
    writeMessages(ctx.paths.t3Db, [
      ['kid', '2026-12-01T11:30:00.000Z'],
      ['other', '2026-12-01T13:00:00.000Z'],
    ]);
    expect(chatActivity(ctx, 'lead')).toBe(s('2026-12-01T11:30:00.000Z'));
    writeRuns(ctx.paths.t3Db, [{ ...run, status: 'completed', completed: '2026-12-01T12:00:00.000Z' }]);
    expect(chatActivity(ctx, 'lead')).toBe(s('2026-12-01T12:00:00.000Z'));
  });
});

describe("changes to a chat over T3's WebSocket RPC", () => {
  test('a stop goes as T3 Stop with a fresh command id, on a token revoked after', async () => {
    const t3 = fakeT3Mcp({});
    try {
      const ctx = testCtx();
      ctx.env.t3Mcp = t3.url;
      t3Sessions(ctx.sh);
      await interrupt(ctx, 'mcp:t1');
      await interrupt(ctx, 'mcp:t1');
      expect(t3.calls).toMatchObject([
        { tool: 'thread.stop', arguments: { type: 'thread.stop', threadId: 'mcp:t1' } },
        { tool: 'thread.stop', arguments: { type: 'thread.stop', threadId: 'mcp:t1' } },
      ]);
      const ids = t3.calls.map((c) => String(c.arguments['commandId']));
      expect(ids.every((id) => id.startsWith('agentlab:'))).toBe(true);
      expect(new Set(ids).size).toBe(2);
      expect(ctx.sh.execs.filter((e) => e.argv[1] === 'auth' && e.argv[3] === 'revoke')).toHaveLength(2);
    } finally {
      t3.stop();
    }
  });

  test("T3's refusal, a refused token and a T3 that is down are errors, never a quiet stop", async () => {
    const t3 = fakeT3Mcp({ 'thread.stop': () => new Error('Run r1 is not interruptible.') });
    const ctx = testCtx();
    ctx.env.t3Mcp = t3.url;
    const url = t3Socket(ctx);
    try {
      t3Sessions(ctx.sh);
      expect(await failure(interrupt(ctx, 'mcp:t1'))).toBe('Run r1 is not interruptible.');
      expect(url).toStartWith('ws://127.0.0.1:');
      expect(url).toEndWith('/ws?orchestrationProtocol=2');
      const refused = failure(dispatchCommand(url, 'wrong', { type: 'thread.archive', threadId: 't1' }));
      expect(await refused).toStartWith('T3 closed the connection');
    } finally {
      t3.stop();
    }
    // its port, closed now (a fixed port like 9 may hang instead of refusing, as on WSL)
    expect(await failure(dispatchCommand(url, 't0k', {}, 2000))).toStartWith('T3 closed the connection');
  });
});

// What the promise failed with ('' when it did not fail).
async function failure(p: Promise<unknown>): Promise<string> {
  return p.then(
    () => '',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}
