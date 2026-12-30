// A T3 chat messages a person with the `message` command: the first one waits for the owner's yes, later ones of that
// chat to that person go without asking, and nothing else about the chat is ever posted.
import { bot, click, fresh, listed, OWNER, receive, slack, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Effect } from 'effect';
import { config } from '#backend/src/core/companion-config.ts';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { route } from '#backend/src/features/companions/utils/routing.ts';
import { MessagesLayer, MessagesService } from '#backend/src/features/messages/index.ts';
import { chatMessages, outbox } from '#backend/src/features/outbox/index.ts';
import { grants } from '#backend/src/features/posts/index.ts';
import { decisions, ledger, settled, state, tasking, type Task } from '#backend/src/features/tasks/index.ts';
import { aSnapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

const THREAD = 'thread-1';
const ASK = 'While working, update Ali of your progress';
const DAY = 24 * 60 * 60 * 1000;

let typed: string | null = ASK;

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  t3Quiet();
  typed = ASK;
  rmSync(config.FILES, { recursive: true, force: true });
  spyOn(t3, 'snapshot').mockImplementation(() =>
    Promise.resolve({ ...aSnapshot('completed'), title: 'Write the report', typed }),
  );
  await chatMessages.tick(); // says which apps it has
});
afterEach(() => {
  mock.restore();
});

// Runs the command as the chat would, the companion's passes going on beside it.
async function run(args: string[], thread = THREAD): Promise<{ code: number; out: string }> {
  let out = '';
  const say = (t: string): void => {
    out += t;
  };
  const command = Effect.runPromise(
    Effect.flatMap(Effect.service(MessagesService), (m) =>
      m.run(args, { root: dirname(config.FILES), thread, out: say, err: say, pollMs: 5, waitMs: 2000 }),
    ).pipe(Effect.provide(MessagesLayer)),
  );
  const pass = async (): Promise<number> => {
    await chatMessages.tick();
    await settled();
    const code = await Promise.race([command, Bun.sleep(5).then(() => null)]);
    return code ?? pass();
  };
  return { code: await pass(), out };
}

const send = (text: string, extra: string[] = ['--asked', 'update Ali of your progress'], to = 'Ali') =>
  run([to, text, ...extra]);
const chatTask = (): Task => {
  const task = state.tasks[`chat-${THREAD}`];
  if (!task) throw new Error('no task for the chat');
  return task;
};
const states = () => ledger.items(chatTask()).map((i) => i.state);
const toAlex = () => bot.messages.filter((m) => m['channel'] === 'D_U_ALI').map((m) => m['text']);
const toOwner = () => bot.messages.filter((m) => m['channel'] === 'D_OWNER').map((m) => JSON.stringify(m));

test('the first message waits for a yes, and the yes lets later ones go at once', async () => {
  const first = await send('Started on it.');
  expect(first.out).toContain("Waiting for your owner's yes");
  expect(toAlex()).toEqual([]);
  expect(toOwner().join('')).toContain('A yes also lets this chat keep updating');
  expect(toOwner().join('')).toContain('Write the report');
  expect(decisions.waiting().map((d) => d.title)).toEqual(['Send this?']);

  await click('post_send', OWNER);
  expect(toAlex()).toEqual(['Started on it.']);
  expect(toOwner().at(-1)).toContain('Stop updates');

  const before = bot.messages.length;
  typed = 'something else entirely';
  const second = await send('Half way.');
  expect(second.out).toContain('Sent to Ali.');
  expect(toAlex()).toEqual(['Started on it.', 'Half way.']);
  expect(bot.messages.length).toBe(before + 1); // the message itself and nothing to the owner
  expect((await run(['status'])).out).toContain('sent');
});

test('files, another person and another chat ask again', async () => {
  await send('Started on it.');
  await click('post_send', OWNER);
  const file = join(dirname(config.FILES), `${basename(config.FILES)}-report.txt`);
  writeFileSync(file, 'x');
  expect((await send('The report.', ['--asked', 'update Ali of your progress', '--file', file])).out).toContain(
    'Waiting',
  );
  expect((await send('Hello.', ['--asked', 'update Ali of your progress'], 'Ali Khan')).out).toContain('Waiting');
  typed = ASK;
  expect((await run(['Ali', 'Hi.', '--asked', 'update Ali of your progress'], 'thread-2')).out).toContain('Waiting');
});

test('without the quoted words, or with words the owner never typed, it always waits and gives no standing yes', async () => {
  await send('One.', []);
  await click('post_send', OWNER);
  expect(state.chat_grants).toBeUndefined();
  expect((await send('Two.', ['--asked', 'tell everyone everything'])).out).toContain('Waiting');
  await click('post_send', OWNER);
  expect((await send('Three.')).out).toContain('Waiting');

  await click('post_send', OWNER);
  expect((await send('Four.', [])).out).toContain('Waiting'); // the standing yes needs the words too
  expect((await send('Five.', ['--asked', 'post all of it now'])).out).toContain('Waiting');
});

test('a no on a later card ends the standing yes, and so do stop, a week unused and the chat’s end', async () => {
  await send('One.');
  await click('post_send', OWNER);
  await send('Two.', []);
  await click('post_skip', OWNER);
  expect((await send('Three.')).out).toContain('Waiting');
  await click('post_send', OWNER);

  expect((await run(['stop', 'ali'])).out).toContain('asks again before it messages Ali');
  expect((await send('Four.')).out).toContain('Waiting');
  await click('post_send', OWNER);

  await click('grant_stop', OWNER);
  expect((await send('Five.')).out).toContain('Waiting');
  await click('post_send', OWNER);

  for (const grant of Object.values(state.chat_grants ?? {})) grant.at -= 8 * DAY;
  expect((await send('Six.')).out).toContain('Waiting');
  await click('post_send', OWNER);

  spyOn(t3, 'states').mockResolvedValue({ [THREAD]: { ...listed(THREAD), closed: true } });
  await grants.sweep();
  expect(Object.keys(state.chat_grants ?? {})).toEqual([]);
  expect((await send('Seven.')).out).toContain('not an open T3 chat');
});

test('an unknown or ambiguous person and the owner are refused in plain words', async () => {
  const unknown = await send('Hi.', [], 'Nobody Atall');
  expect(unknown.code).toBe(1);
  expect(unknown.out).toContain('called "Nobody Atall"');
  expect(unknown.out).not.toContain('"owner" posts');
  spyOn(chat, 'findUser').mockReturnValue([null, '"Ali" matches 2 people: Ali Example, Ali Khan']);
  const several = await send('Hi.', [], 'Ali');
  expect(several.out).toContain('Ali Example, Ali Khan');
  expect((await send('Hi.', [], 'owner')).out).toContain('that is your owner');
});

test('a send the chat app refuses is told to the agent', async () => {
  await send('One.');
  await click('post_send', OWNER);
  spyOn(bot.asClient().chat, 'postMessage').mockRejectedValue(
    new Error('not sent: on WhatsApp a companion writes only in a chat that wrote to it'),
  );
  const refused = await send('Two.');
  expect(refused.code).toBe(1);
  expect(refused.out).toContain('only in a chat that wrote to it');
});

test('a no, and a yes whose send failed, are told to the chat; a yes that went out is not', async () => {
  const said = spyOn(t3, 'send').mockResolvedValue({ ok: true });
  spyOn(t3, 'states').mockResolvedValue({ [THREAD]: listed(THREAD) });
  await send('One.', []);
  await click('post_send', OWNER);
  await settled();
  expect(said).not.toHaveBeenCalled();

  await send('Two.', []);
  await click('post_skip', OWNER);
  await settled();
  expect(said).toHaveBeenCalledTimes(1);
  expect(said.mock.calls[0]?.[0]).toBe(THREAD);
  expect(said.mock.calls[0]?.[1]).toContain('said no to your message to Ali (“Two.”)');

  await send('Three.', []);
  const post = spyOn(bot.asClient().chat, 'postMessage').mockRejectedValue(new Error('not sent: no such chat'));
  await click('post_send', OWNER);
  await settled();
  post.mockRestore();
  expect(states().at(-1)).toBe('failed');
  expect(said).toHaveBeenCalledTimes(2);
  expect(said.mock.calls[1]?.[1]).toContain('it was not sent: ');
});

test('the person’s answer goes into the chat as theirs, and nothing is posted about it', async () => {
  await send('One.');
  await click('post_send', OWNER);
  const before = bot.messages.length;
  const sent = ledger.items(chatTask())[0]?.msgs?.[0]?.[1] ?? '';
  const said = spyOn(t3, 'send').mockResolvedValue({ ok: true });
  await receive(route, {
    type: 'message',
    channel: 'D_U_ALI',
    channel_type: 'im',
    user: 'U_ALI',
    text: 'Looks good, ship it.',
    ts: '900.1',
    thread_ts: sent,
  });
  expect(said).toHaveBeenCalledTimes(1);
  const [thread, words] = said.mock.calls[0] ?? [];
  expect(thread).toBe(THREAD);
  expect(words).toContain("not your owner's");
  expect(words).toContain('Looks good, ship it.');
  expect(bot.messages.length).toBe(before);
});

test('the chat going on, failing or being archived posts nothing', async () => {
  await send('One.');
  await click('post_skip', OWNER);
  const before = bot.messages.length;
  const task = chatTask();
  spyOn(t3, 'hasOpenRun').mockResolvedValue(true);
  spyOn(t3, 'states').mockResolvedValue({});
  await outbox.tick(task);
  await tasking.tick(task);
  await tasking.watchLine(task, Date.now() + DAY);
  await settled();
  expect(bot.messages.length).toBe(before);
  expect(states()).toEqual(['rejected']);
  expect(task.phase ?? 'answered').toBe('answered');
  expect(task.turn).toBeUndefined();
});

test('with no companion the command says so in one line', async () => {
  rmSync(config.FILES, { recursive: true, force: true });
  let out = '';
  const code = await Effect.runPromise(
    Effect.flatMap(Effect.service(MessagesService), (m) =>
      m.run(['Ali', 'Hi.'], {
        root: dirname(config.FILES),
        thread: THREAD,
        out: (t) => (out += t),
        err: (t) => (out += t),
      }),
    ).pipe(Effect.provide(MessagesLayer)),
  );
  expect(code).toBe(1);
  expect(out.trim().split('\n')).toHaveLength(1);
  expect(out).toContain('`companion` skill');
});
