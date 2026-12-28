// The agent's end of Docket's MCP server: what goes along with a chat's message to the service.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { THREAD_HEADER } from '@agentlab/core/mcp';
import { Effect, Layer } from 'effect';
import Fastify from 'fastify';
import { AgentCtx } from '#backend/src/core/agent-ctx.ts';
import { Runner } from '#backend/src/core/runner.ts';
import { DocketMcpController, type Owners } from '#backend/src/features/docket-mcp/index.ts';

const dir = mkdtempSync(join(tmpdir(), 'docket-relay-'));
const app = Fastify();
afterAll(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('a chat’s message to Docket', () => {
  test('says which run the chat works for, when it is a run’s', async () => {
    const docketMcpKey = join(dir, 'key');
    writeFileSync(docketMcpKey, 'x'.repeat(12));
    writeFileSync(join(dir, 'environment-id'), 'env-1\n');
    const sent: object[] = [];
    const owners: Owners = {
      speaksFor: () => Effect.succeed(''),
      bridged: () => Effect.succeed(false),
      runOf: (thread) => Effect.succeed(thread === 't-run' ? 'run-1' : undefined),
    };
    const link = {
      client: {
        mcp: (input: object) => {
          sent.push(input);
          return Promise.resolve({ message: null });
        },
      },
    };
    const controller = Effect.runSync(
      DocketMcpController.pipe(
        Effect.provide(DocketMcpController.layer),
        Effect.provide(
          Layer.mergeAll(
            AgentCtx.layer({ paths: { docketMcpKey, t3Db: join(dir, 'statev2.sqlite') } } as Parameters<
              typeof AgentCtx.layer
            >[0]),
            Runner.layer(Effect),
          ),
        ),
      ),
    );
    Effect.runSync(controller.register(app, owners, link as unknown as Parameters<typeof controller.register>[2]));
    for (const thread of ['t-run', 't-own']) {
      const headers = { authorization: `Bearer ${'x'.repeat(12)}`, [THREAD_HEADER]: thread };
      await app.inject({ method: 'POST', url: '/mcp', headers, payload: { jsonrpc: '2.0', method: 'ping' } });
    }
    expect(sent).toMatchObject([
      { thread: 't-run', run: 'run-1', environment: 'env-1' },
      { thread: 't-own', environment: 'env-1' },
    ]);
    expect(sent[1]).not.toHaveProperty('run');
  });
});
