// The chat cleanup setting as the agent keeps it and answers for it.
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
import { chatCleanup, EVERY_CHAT_CLEANUP, testRun } from '#tests/backend/support/host/helpers.ts';

function settings(text?: string) {
  const ctx = testCtx();
  mkdirSync(dirname(ctx.paths.settings), { recursive: true });
  if (text !== undefined) writeFileSync(ctx.paths.settings, text);
  return ctx;
}

const read = (saved: unknown) => readChatCleanup(settings(JSON.stringify({ chat_cleanup: saved })).paths.settings);

test('a missing, broken or older setting keeps everything, the suggested days filled in', () => {
  for (const text of [undefined, 'not json', '{}'])
    expect(readChatCleanup(settings(text).paths.settings)).toEqual(NO_CHAT_CLEANUP);
  const older = { helpers: true, reviews: true, started: true, own: true, copies: true, files: true };
  for (const saved of [true, older, { chats: true, copies: true }, { chats: {}, copies: 'true', files: true }])
    expect(read(saved)).toEqual(NO_CHAT_CLEANUP);
  expect(Object.entries(NO_CHAT_CLEANUP.chats).map(([kind, r]) => `${kind} ${r.action} ${r.days}`)).toEqual([
    'helpers keep 7',
    'reviews keep 7',
    'watches keep 30',
    'tasks keep 30',
    'runs keep 30',
    'other keep 30',
    'own keep 30',
  ]);
  expect(NO_CHAT_CLEANUP.files).toEqual({ on: false, deletedDays: 7, days: 30, fullDays: 14 });
});

test('each kind is read on its own: a bad or out-of-range one is kept, the others stand', () => {
  const chats = {
    helpers: { action: 'delete', days: 1 },
    reviews: { action: 'delete', days: 0 },
    watches: { action: 'delete', days: 366 },
    tasks: { action: 'delete', days: 2.5 },
    runs: { action: 'burn', days: 7 },
    other: true,
    own: { action: 'archive', days: 365 },
  };
  expect(read({ chats, copies: true, files: { on: true, deletedDays: 0, days: 30, fullDays: 14 } })).toEqual(
    chatCleanup({ helpers: { action: 'delete', days: 1 }, own: { action: 'archive', days: 365 } }, { copies: true }),
  );
});

test('the setting is saved whole beside the other settings, and only as a whole valid one', async () => {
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
  const far = { ...EVERY_CHAT_CLEANUP.chats, own: { action: 'delete', days: 366 } };
  for (const bad of [{ own: true }, { ...EVERY_CHAT_CLEANUP, copies: 'yes' }, { ...EVERY_CHAT_CLEANUP, chats: far }])
    expect((await save(bad)).statusCode).toBe(400);
  expect((await save(EVERY_CHAT_CLEANUP)).json()).toEqual(EVERY_CHAT_CLEANUP);
  expect(await get(runtime.chatCleanup.path)).toEqual(EVERY_CHAT_CLEANUP);
  expect(JSON.parse(readFileSync(ctx.paths.settings, 'utf8'))).toEqual({
    usage_keepalive: true,
    chat_cleanup: EVERY_CHAT_CLEANUP,
  });
  await app.close();
});
