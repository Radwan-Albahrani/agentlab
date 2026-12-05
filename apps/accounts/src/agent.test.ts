// The Accounts app wired together on a real Valkey: what its routes and the Docket link refuse.
import { afterAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { connection } from '@agentlab/queue';
import { agentOf, docketHandlers, type Agent } from './agent.ts';
import { openRuns } from './db/index.ts';
import { server } from './server.ts';
import { testCtx } from './testing.ts';

const socket = process.env['AGENTLAB_TEST_QUEUE'];
const closers: (() => Promise<void> | void)[] = [];

afterAll(async () => {
  for (const close of closers.toReversed()) await close();
});

function agent(): Agent {
  const ctx = testCtx(); // owned by sara@example.com
  const { db, close } = openRuns(join(ctx.paths.state, 'runs.db'));
  const a = agentOf(ctx, db, connection(socket));
  closers.push(
    close,
    () => a.agentQueue.close(),
    () => a.docketQueue.close(),
  );
  return a;
}

describe.skipIf(!socket)('the Accounts app', () => {
  test('a sign-in or connector named like an object property is no sign-in', async () => {
    const app = await server(agent());
    closers.push(() => app.close());
    for (const p of ['toString', 'constructor', 'mcp-constructor', 'mcp-__proto__']) {
      expect((await app.inject({ method: 'GET', url: `/api/state?p=${p}` })).statusCode).toBe(404);
    }
    for (const [action, p] of [
      ['start', 'constructor'],
      ['send', 'toString'],
      ['mcp-add', 'constructor'],
      ['mcp-login', 'hasOwnProperty'],
    ]) {
      const res = await app.inject({ method: 'POST', url: '/api/act', payload: { action, p, text: 'x' } });
      expect([action, p, res.statusCode]).toEqual([action, p, 400]);
    }
  });

  test("a mention someone other than the agent's owner wrote never starts its companions", async () => {
    const a = agent();
    const handlers = docketHandlers(a);
    const input = {
      mentionId: 'm1',
      companion: 'maya',
      issue: {
        identifier: 'AGE-3',
        title: 'Flaky login test',
        body: '',
        url: 'https://hub.example/docket/AGE-3',
        board: { id: 'b1', key: 'AGE', name: 'Agentlab' },
        labels: [],
        priority: 2,
      },
      comment: {
        id: 'c1',
        body: '@maya look',
        by: { kind: 'person' as const, email: 'omar@example.com' },
        byName: 'Omar',
      },
    };
    expect(handlers.runMention(input)).rejects.toMatchObject({ status: 403 });
    expect(await a.docketQueue.getJob('mention-m1')).toBeUndefined();
  });
});
