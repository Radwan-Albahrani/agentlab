// The chat cleanup switches as the agent keeps them and answers for them.
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { accounts } from '@agentlab/core/accounts';
import { NO_CHAT_CLEANUP } from '@agentlab/core/chat-cleanup';
import { runtime } from '@agentlab/core/runtime';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { Effect, Layer } from 'effect';
import Fastify from 'fastify';
import { AgentCtx } from '#backend/src/core/agent-ctx.ts';
import { Database, MIGRATIONS } from '#backend/src/core/database.ts';
import { Runner } from '#backend/src/core/runner.ts';
import { readChatCleanup } from '#backend/src/features/agent-settings/index.ts';
import { CleanupRetentionController } from '#backend/src/features/cleanup/retention.controller.ts';
import { testCtx } from '#tests/support/accounts/agent.ts';
import { openMigrated } from '#tests/support/migrated.ts';
import { EVERY_CHAT_CLEANUP, testRun } from '#tests/backend/support/host/helpers.ts';

function settings(text?: string) {
  const ctx = testCtx();
  mkdirSync(dirname(ctx.paths.settings), { recursive: true });
  if (text !== undefined) writeFileSync(ctx.paths.settings, text);
  return ctx;
}

test('a missing, broken or odd setting is off', () => {
  for (const text of [undefined, 'not json', '{}', '{"chat_cleanup":true}', '{"chat_cleanup":{"own":"true"}}'])
    expect(readChatCleanup(settings(text).paths.settings)).toEqual(NO_CHAT_CLEANUP);
  const one = settings('{"chat_cleanup":{"own":true,"files":1}}');
  expect(readChatCleanup(one.paths.settings)).toEqual({ ...NO_CHAT_CLEANUP, own: true });
});

test('the switches are saved whole beside the other settings, and only as booleans', async () => {
  const ctx = settings('{"usage_keepalive":true}');
  const { db } = openMigrated('', MIGRATIONS.accounts);
  const controller = Effect.runSync(
    CleanupRetentionController.pipe(
      Effect.provide(CleanupRetentionController.layer),
      Effect.provide(Layer.mergeAll(AgentCtx.layer(ctx), Layer.succeed(Database, db), Layer.succeed(Runner, testRun))),
    ),
  );
  const app = Fastify();
  useContracts(app);
  controller.routes(app);
  const get = async (url: string) => (await app.inject({ method: 'GET', url })).json<object>();
  const save = (payload: object) => app.inject({ method: 'POST', url: accounts.saveChatCleanup.path, payload });

  expect(await get(accounts.chatCleanup.path)).toEqual(NO_CHAT_CLEANUP);
  for (const bad of [{ own: true }, { ...EVERY_CHAT_CLEANUP, own: 'yes' }])
    expect((await save(bad)).statusCode).toBe(400);
  expect((await save(EVERY_CHAT_CLEANUP)).json()).toEqual(EVERY_CHAT_CLEANUP);
  expect(await get(runtime.chatCleanup.path)).toEqual(EVERY_CHAT_CLEANUP);
  expect(JSON.parse(readFileSync(ctx.paths.settings, 'utf8'))).toEqual({
    usage_keepalive: true,
    chat_cleanup: EVERY_CHAT_CLEANUP,
  });
  await app.close();
});
