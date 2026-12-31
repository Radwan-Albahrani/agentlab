// The run over T3's old chats in the agent: what runs.db and the host say of each, the pace, and when it stops.
import { expect, test } from 'bun:test';
import type { ChatCleanup } from '@agentlab/core/chat-cleanup';
import { CHAT_KINDS } from '@agentlab/core/cleanup-rules';
import { PR_OPEN } from '@agentlab/core/runtime';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { T3Refused } from '@agentlab/t3';
import type { T3Chat } from '@agentlab/t3';
import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { AgentCtx } from '#backend/src/core/agent-ctx.ts';
import { Database, MIGRATIONS } from '#backend/src/core/database.ts';
import { chats } from '#backend/src/features/chats/schema.ts';
import { CleanupRetentionService, PACING, type RetentionAsk } from '#backend/src/features/cleanup/retention.service.ts';
import { writeChatCleanup } from '#backend/src/features/agent-settings/index.ts';
import { mentions } from '#backend/src/features/mentions/schema.ts';
import { qaKitRuns } from '#backend/src/features/qa-kits/schema.ts';
import { waits } from '#backend/src/features/waits/schema.ts';
import { watchCheckChats } from '#backend/src/features/watches/schema.ts';
import { chatCleanup, EVERY_CHAT_CLEANUP } from '#tests/backend/support/host/helpers.ts';
import { testCtx } from '#tests/support/accounts/agent.ts';
import { openMigrated } from '#tests/support/migrated.ts';
import { stubClient } from '#tests/support/t3/testing.ts';

const old = Date.now() - 40 * DAY_MS;
const chat = (id: string, over: Partial<T3Chat> = {}): T3Chat => ({
  id,
  check: false,
  parents: [],
  helper: false,
  sideChat: false,
  quietSince: old,
  pinned: false,
  archived: false,
  hold: '',
  ...over,
});
const ask = (over: Partial<RetentionAsk> = {}): RetentionAsk => ({
  apply: true,
  max: 300,
  open: [],
  reviews: [],
  unread: [],
  ...over,
});
const FAST = { ...PACING, gapMs: 0 };

// T3 holding `held`, which forgets what it deletes and archives; runs.db knows `ours` as companions' tasks.
function world(
  held: T3Chat[],
  ours: string[] = [],
  on: { refuse?: string; wait?: number; later?: T3Chat[]; rules?: ChatCleanup } = {},
) {
  const sent: string[] = [];
  let now = held;
  const command = (verb: string, id: string) =>
    Effect.gen(function* commanded() {
      if (id === on.refuse) return yield* Effect.fail(T3Refused.of('no'));
      sent.push(`${verb} ${id}`);
      now = now.filter((c) => c.id !== id);
      if (on.wait) yield* Effect.sleep(on.wait);
    });
  const t3 = stubClient({
    // a look at a single family comes right before its command: `later` is what has happened by then
    retention: (ids) => Effect.succeed(ids ? (on.later ?? now) : now),
    delete: (id) => command('delete', id),
    archive: (id) => command('archive', id),
  });
  const ctx = testCtx();
  const { db } = openMigrated('', MIGRATIONS.accounts);
  for (const id of ours)
    db.insert(chats).values({ threadId: id, purpose: 'bridge', companionId: 'pal', createdMs: old }).run();
  const service = Effect.runSync(
    CleanupRetentionService.pipe(
      Effect.provide(CleanupRetentionService.layer),
      Effect.provide(
        Layer.mergeAll(AgentCtx.layer({ ...ctx, t3: { ...ctx.t3, client: () => t3 } }), Layer.succeed(Database, db)),
      ),
    ),
  );
  const set = (rules: ChatCleanup) => {
    writeChatCleanup(ctx.paths.settings, rules);
  };
  set(on.rules ?? EVERY_CHAT_CLEANUP);
  return { db, sent, set, run: (a = ask(), pacing = FAST) => Effect.runPromise(service.run(a, pacing)) };
}

const HELD = () => [
  chat('lead'),
  chat('helper', { parents: ['lead'], helper: true }),
  chat('mine'),
  chat('pinned', { pinned: true }),
];

const nothing = { done: {}, kept: {}, more: false, stopped: '' };
const deleted = (n: number) => ({ archive: 0, delete: n });
const archived = (n: number) => ({ archive: n, delete: 0 });

test('with every kind kept nothing is counted, reported or sent', async () => {
  const w = world(HELD(), ['lead'], { rules: chatCleanup() });
  for (const apply of [false, true]) expect(await w.run(ask({ apply }))).toEqual(nothing);
  expect(w.sent).toEqual([]);
});

test('a kind turned off stays and is not reported, and turning it on acts on it', async () => {
  const w = world(HELD(), ['lead'], { rules: chatCleanup({ own: { action: 'archive', days: 30 } }) });
  expect(await w.run()).toEqual({ ...nothing, done: { own: archived(1) }, kept: { pinned: 1 } }); // a pinned chat
  expect(w.sent).toEqual(['archive mine']);
  w.set(chatCleanup({ helpers: { action: 'delete', days: 7 } }));
  expect(await w.run()).toEqual({ ...nothing, done: { helpers: deleted(1) } });
  expect(w.sent).toEqual(['archive mine', 'delete helper']);
});

test('a dry run counts what would go by kind and action, says why the rest stays, and sends nothing', async () => {
  const w = world(HELD(), ['lead']);
  expect(await w.run(ask({ apply: false }))).toEqual({
    ...nothing,
    done: { helpers: deleted(1), tasks: deleted(1), own: archived(1) },
    kept: { pinned: 1 },
  });
  expect(w.sent).toEqual([]);
});

test('runs.db and T3 tell the kinds apart, and a chat that fits several is the first of them', async () => {
  const held = [
    chat('helper review', { helper: true }),
    chat('review of the companion'),
    chat('review of a run'),
    chat('watched', { check: true }),
    chat('check chat'),
    chat('watch purpose'),
    chat('run'),
    chat('mention'),
    chat('task'),
    chat('kit'),
    chat('mine'),
  ];
  const w = world(held, ['task', 'review of the companion', 'helper review']);
  const rows = [
    ['review of a run', 'review'],
    ['watch purpose', 'watch'],
    ['run', 'work'],
  ] as const;
  for (const [threadId, purpose] of rows) w.db.insert(chats).values({ threadId, purpose, createdMs: old }).run();
  // a companion's review chat is kept as its other chats are, once the companion no longer names it
  w.db.update(chats).set({ purpose: 'review' }).where(eq(chats.threadId, 'task')).run();
  // a check chat that is also a companion's task is a watch's
  w.db.insert(chats).values({ threadId: 'check chat', purpose: 'bridge', createdMs: old }).run();
  w.db.insert(watchCheckChats).values({ thread: 'check chat', opened: old, tools: {} }).run();
  w.db
    .insert(mentions)
    .values({ mentionId: 'm', issue: 'i', root: 'c', companion: '', thread: 'mention', state: 'answered', atMs: old })
    .run();
  w.db.insert(qaKitRuns).values({ repo: 'o/r', project: '/p', thread: 'kit', state: 'ended', startedMs: old }).run();
  const got = await w.run(ask({ apply: false, reviews: ['review of the companion', 'helper review'] }));
  expect(got.done).toEqual({
    helpers: deleted(1),
    reviews: deleted(2),
    watches: deleted(3),
    runs: deleted(2),
    tasks: deleted(1),
    other: deleted(1),
    own: archived(1),
  });
  // and each kind alone takes its own
  for (const kind of CHAT_KINDS) {
    w.set(chatCleanup({ [kind]: { action: 'delete', days: 30 } }));
    expect(Object.keys((await w.run(ask({ apply: false, reviews: ['review of the companion'] }))).done)).toEqual([
      kind,
    ]);
  }
});

test("helpers go before their parent, and a person's chat is deleted only when theirs are set to", async () => {
  const w = world(HELD(), ['lead']);
  await w.run();
  expect(w.sent).toEqual(['delete helper', 'delete lead', 'archive mine']);
  const mine = world([chat('mine', { archived: true })], [], {
    rules: chatCleanup({ own: { action: 'delete', days: 30 } }),
  });
  expect(await mine.run()).toEqual({ ...nothing, done: { own: deleted(1) } });
  expect(mine.sent).toEqual(['delete mine']);
});

test('what runs.db or the host says is not over stays', async () => {
  const w = world([chat('waiting'), chat('forgotten'), chat('task'), chat('mute')], ['mute']);
  w.db
    .insert(waits)
    .values({ t3RunId: 'r1', threadId: 'waiting', stoppedMs: old, dueMs: Date.now(), updatedMs: old })
    .run();
  w.db.insert(waits).values({ t3RunId: 'r2', threadId: 'forgotten', stoppedMs: old, dueMs: old, updatedMs: old }).run();
  const got = await w.run(ask({ open: ['task'], unread: ['pal'] }));
  expect(got.kept).toEqual({
    'waiting on a usage limit': 1,
    'companion task open': 1,
    "its companion can't be read": 1,
  });
  expect(w.sent).toEqual(['archive forgotten']);
});

test("a review's chat goes after its days, whether its pull request is open or not, but not while it still works", async () => {
  const week = { quietSince: Date.now() - 8 * DAY_MS };
  const w = world(
    [
      chat('review', { ...week, hold: PR_OPEN }),
      chat('busy', { ...week, hold: 'running' }),
      chat('task', week),
      chat('docket', week),
    ],
    ['review', 'busy', 'task'],
  );
  w.db.insert(chats).values({ threadId: 'docket', purpose: 'review', createdMs: old }).run();
  expect(await w.run(ask({ reviews: ['review', 'busy'] }))).toMatchObject({
    done: { reviews: deleted(2) },
    kept: { running: 1, recent: 1 },
  });
  expect(w.sent).toEqual(['delete review', 'delete docket']);
});

test('a chat picked up since the list was made is left', async () => {
  const w = world([chat('a')], ['a'], { later: [chat('a', { hold: 'running' })] });
  expect((await w.run()).done).toEqual({});
  expect(w.sent).toEqual([]);
});

test("a run stops at T3's first refusal, at a slow answer and at its cap", async () => {
  const two = () => [chat('a'), chat('b')];
  const one = { done: { tasks: deleted(1) } };
  const refused = world(two(), ['a', 'b'], { refuse: 'a' });
  expect(await refused.run()).toMatchObject({ done: {}, stopped: 'no' });
  expect(refused.sent).toEqual([]);

  const slow = world(two(), ['a', 'b'], { wait: 20 });
  expect(await slow.run(ask(), { ...FAST, slowMs: 5 })).toMatchObject({ ...one, stopped: 'T3 answers slowly' });
  expect(slow.sent).toEqual(['delete a']);

  const capped = world(two(), ['a', 'b']);
  expect(await capped.run(ask({ max: 1 }))).toMatchObject({ ...one, more: true });
  expect(await capped.run(ask({ max: 1 }))).toMatchObject({ ...one, more: false });
  expect(capped.sent).toEqual(['delete a', 'delete b']);
});
