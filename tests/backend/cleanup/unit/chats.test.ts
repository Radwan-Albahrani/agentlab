// The host's side of the old chats' cleanup: what it asks an agent's Accounts app, and what it reports.
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { CleanupChatsService, RUN_CAP } from '#backend/src/features/cleanup/chats.service.ts';
import { chatLine } from '#backend/src/features/cleanup/utils/janitor.ts';
import {
  accountsAnswer,
  chatCleanup,
  EVERY_CHAT_CLEANUP,
  fakeHost,
  switchedOn,
} from '#tests/backend/support/host/helpers.ts';

const fake = fakeHost();
const chats = CleanupChatsService.make(fake.host);
afterAll(() => {
  rmSync(fake.host.paths.data, { recursive: true, force: true });
});

const done = (over: object = {}) => accountsAnswer({ done: {}, kept: {}, more: false, stopped: '', ...over });
const gone = (n: number) => ({ archive: 0, delete: n });
const away = (n: number) => ({ archive: n, delete: 0 });
// the batches asked for: the calls that carry a body
const asked = () =>
  fake.calls.flatMap((c) => {
    const at = c.cmd.indexOf('--data-binary');
    return at < 0 ? [] : [JSON.parse(c.cmd[at + 1] ?? '{}') as object];
  });
const tidy = (dry: boolean) => Effect.runPromise(chats.tidy('sara', 'c1', dry));

test('batches are asked for up to the cap, and reported by kind with why the rest stays', async () => {
  fake.calls.length = 0;
  const batches = [
    done({ done: { helpers: gone(200) }, kept: { recent: 9 }, more: true }),
    done({
      done: { helpers: gone(40), reviews: gone(3), runs: gone(2), own: away(1) },
      kept: { recent: 9 },
    }),
  ];
  fake.answer = switchedOn(() => batches.shift() ?? done());
  const items = await tidy(false);
  expect(asked()).toEqual([
    { apply: true, max: RUN_CAP, open: [], reviews: [], unread: ['helper'] },
    { apply: true, max: RUN_CAP - 200, open: [], reviews: [], unread: ['helper'] },
  ]);
  expect(chatLine('sara', items)).toBe(
    'sara: 240 old helper chats deleted, 3 old review chats deleted, 2 old board run chats deleted, 1 of your chats archived',
  );
  expect(items.filter((i) => i.outcome === 'skipped')).toMatchObject([{ name: '9 chats', why: 'kept: recent' }]);
});

test("each line says the days set for its kind and the action, an archived chat's way back too", async () => {
  fake.calls.length = 0;
  const rules = chatCleanup({
    watches: { action: 'archive', days: 1 },
    own: { action: 'delete', days: 90 },
  });
  fake.answer = switchedOn(() => done({ done: { watches: away(2), own: gone(3) } }), rules);
  expect((await tidy(true)).map((i) => [i.name, i.why])).toEqual([
    ['2 old watch chats would be archived', 'quiet 1 day; unarchive one in T3 to have it back'],
    ['3 of your chats would be deleted', 'quiet 90 days'],
  ]);
});

test('a dry run says what would go, and an agent that cannot answer keeps its chats', async () => {
  fake.calls.length = 0;
  fake.answer = switchedOn(() => done({ done: { helpers: gone(1) } }));
  expect(chatLine('sara', await tidy(true))).toBe('sara: 1 old helper chat would be deleted');
  fake.answer = switchedOn(() => accountsAnswer({ error: 'down' }, 502));
  const items = await tidy(false);
  expect(items).toMatchObject([{ name: 'old chats', outcome: 'skipped' }]);
  expect(chatLine('sara', items)).toBe('');
});

test('no chat is asked about where nothing is switched on, or the agent is too old or unreachable to say', async () => {
  const one = () => done({ done: { helpers: gone(1) } });
  const filesOnly = switchedOn(one, chatCleanup({}, { copies: true, files: EVERY_CHAT_CLEANUP.files }));
  const older = { helpers: true, reviews: true, started: true, own: true, copies: true, files: true };
  for (const answer of [
    switchedOn(one, chatCleanup()),
    filesOnly,
    () => accountsAnswer({ error: 'not found' }, 404), // an older agent
    () => accountsAnswer(older), // one whose setting is still a switch per kind
    () => accountsAnswer({}),
    () => ({ code: 7, out: '' }),
  ]) {
    fake.calls.length = 0;
    fake.answer = answer;
    expect(await tidy(false)).toEqual([]);
    expect(asked()).toEqual([]);
    expect(fake.calls.every((c) => c.cmd.at(-1)?.endsWith('/api/t3/chat-cleanup'))).toBe(true);
  }
});

test('the host agent is asked the same way, on its own address, and its own chats may be switched alone', async () => {
  fake.calls.length = 0;
  fake.answer = switchedOn(
    () => done({ done: { own: away(2) } }),
    chatCleanup({ own: { action: 'archive', days: 30 } }),
  );
  const items = await Effect.runPromise(chats.tidy('host', null, false));
  expect(chatLine('host agent', items)).toBe('host agent: 2 of your chats archived');
  expect(fake.calls.map((c) => c.cmd[0])).not.toContain('docker');
});

test("a companion's open tasks and its reviews are named, and one whose records cannot be read is said", async () => {
  fake.calls.length = 0;
  fake.answer = switchedOn(() => done());
  const companion = fake.cfg.companions.find((c) => c.agent === 'sara');
  if (!companion) throw new Error('no companion in the fixture');
  const folder = join(fake.host.paths.companions, companion.name);
  mkdirSync(folder, { recursive: true });
  const db = new Database(join(folder, 'companion.db'));
  db.run('create table tasks (id text, kind text, thread_id text, status text)');
  db.run('create table chat_states (thread_id text, owner_key text)');
  db.run("insert into tasks values ('1', 'task', 'going', 'working'), ('2', 'task', 'over', 'done')");
  // 'over' is a task's chat too, so it is no review's alone
  db.run("insert into tasks values ('3', 'review', 'read', 'done'), ('4', 'review', 'over', 'done')");
  db.run("insert into chat_states values ('asked', '1'), ('old', '2'), ('read before', '3')");
  db.close();
  await tidy(true);
  expect(asked()[0]).toMatchObject({ open: ['asked', 'going'], reviews: ['read', 'read before'], unread: [] });
  rmSync(join(folder, 'companion.db'));
  mkdirSync(join(folder, 'companion.db'));
  fake.calls.length = 0;
  await tidy(true);
  expect(asked()[0]).toMatchObject({ open: [], reviews: [], unread: [companion.name] });
});
