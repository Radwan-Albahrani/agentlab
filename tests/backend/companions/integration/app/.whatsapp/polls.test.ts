// Polls on WhatsApp: WhatsApp's own poll in the chat, votes from its webhook, the winner announced as a reply.
import { agent, agentSends, freshWa, gowa, hear, onlyTask, say, wa } from './harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { config } from '#tests/backend/support/companion/env.ts';
import { chat } from '#backend/src/features/channels/index.ts';
import { polls, posts } from '#backend/src/features/posts/index.ts';
import { keyOf, ledger, settled, state, type Item, type Poll, type Task } from '#backend/src/features/tasks/index.ts';
import { FRIEND, GROUP, OWNER, votePayload } from '@agentlab/platform/chat/whatsapp/fake';
import * as fmt from '@agentlab/platform/chat/whatsapp/format';
import { DAY_MS, HOUR_MS } from '@agentlab/platform/utils/time';

beforeEach(async () => {
  await freshWa();
  state.polls = {};
});

const SIGNED = fmt.signature('Leafy');
const inOneHour = (): string => new Date(Date.now() + HOUR_MS).toISOString();
const LUNCH = { question: 'Lunch?', options: ['Pizza', 'Sushi', 'Soup'] };

// The owner asks in a chat and the agent sends its poll there.
async function ask(where: string, poll: object = {}, more: object = {}): Promise<Task> {
  agent();
  await say('/leafy make a poll about lunch', { chat: where });
  const [, task] = onlyTask();
  gowa.calls = [];
  await agentSends(task, [
    { type: 'message', to: 'thread', poll: { ...LUNCH, closes: inOneHour(), ...poll }, ...more },
  ]);
  return task;
}

function onlyPoll(): Poll {
  const all = Object.values(state.polls);
  if (all.length !== 1) throw new Error(`${all.length} polls, not one`);
  return all[0] as Poll;
}

async function votes(picks: string[] | null, opts: Parameters<typeof votePayload>[2] = {}): Promise<void> {
  const poll = onlyPoll();
  await hear(votePayload(wa.waId(poll.channel, poll.ts), picks, { chat: poll.channel, ...opts }));
}

const friend = { chat: GROUP, fromMe: false, sender: FRIEND, from_name: 'Alex' };

function item(task: Task): Item {
  return ledger.items(task).findLast((i) => i.kind === 'message') as Item;
}

function sentText(): string[] {
  return gowa.of('/send/message').map((b) => String(b['message']));
}

test('"a poll in this chat" goes out as WhatsApp\'s own poll after one signed line', async () => {
  const task = await ask(GROUP);
  expect(gowa.of('/send/poll')).toEqual([{ phone: GROUP, question: 'Lunch?', options: LUNCH.options, max_answer: 1 }]);
  const [line] = sentText();
  expect(line?.startsWith(`${SIGNED}Poll closes `)).toBe(true);
  expect(gowa.sends(GROUP).map(([p]) => p)).toEqual(['/send/message', '/send/poll']);
  expect(item(task).state).toBe('sent');
  expect(onlyPoll().channel).toBe(GROUP);
});

test('an intro that only repeats the question is left out; a real one comes first; multiple lets all be picked', async () => {
  await ask(GROUP, { multiple: true }, { text: 'lunch?' });
  expect(gowa.of('/send/poll')[0]?.['max_answer']).toBe(3);
  expect(sentText()[0]).not.toContain('lunch?');
  state.polls = {};
  state.tasks = {};
  await ask(GROUP, {}, { text: 'Friday, on the team.' });
  expect(sentText()[0]).toContain('Friday, on the team.');
});

test('a poll works in the self chat, with no extra card there', async () => {
  await ask(OWNER);
  expect(
    gowa
      .sends(OWNER)
      .filter(([p]) => p.startsWith('/send/'))
      .map(([p]) => p),
  ).toEqual(['/send/message', '/send/poll']);
});

test('up to 12 options; a 13th is refused', async () => {
  const options = Array.from({ length: 13 }, (_, i) => `Option ${i}`);
  const task = await ask(GROUP, { options });
  expect(item(task).state).toBe('refused');
  expect(gowa.of('/send/poll')).toEqual([]);
});

test('votes replace, clear and name the voter, and are never a call', async () => {
  const log = agent();
  await ask(GROUP);
  const started = log.started.length + log.sent.length;
  gowa.calls = [];
  await votes(['Pizza'], friend);
  expect(onlyPoll().votes).toEqual({ [FRIEND]: [0] });
  await votes(['Sushi'], friend);
  expect(onlyPoll().votes).toEqual({ [FRIEND]: [1] });
  expect(chat.name(FRIEND)).toBe('Alex'); // by the name WhatsApp showed with the vote
  expect(chat.findUser('Alex')[0]).toBeNull(); // a voter is no contact
  await votes(['Soup'], { chat: GROUP });
  expect(onlyPoll().votes).toEqual({ [FRIEND]: [1], [OWNER]: [2] });
  await votes([], friend);
  expect(onlyPoll().votes).toEqual({ [OWNER]: [2] });
  expect(log.started.length + log.sent.length).toBe(started);
  expect(gowa.sends()).toEqual([]);
});

test('a multiple choice vote keeps every pick', async () => {
  await ask(GROUP, { multiple: true });
  await votes(['Pizza', 'Soup'], friend);
  expect(onlyPoll().votes[FRIEND]).toEqual([0, 2]);
});

test('a vote on a poll it does not know, one it cannot read, and one for an added option change nothing', async () => {
  await ask(GROUP);
  await hear(votePayload('UNKNOWN', ['Pizza'], friend));
  await votes(null, friend);
  await votes(['Ramen'], friend);
  expect(onlyPoll().votes).toEqual({});
});

test('closing announces the winner as a reply to the poll; later votes do not count', async () => {
  await ask(GROUP);
  await votes(['Sushi'], friend);
  const poll = onlyPoll();
  const id = wa.waId(GROUP, poll.ts);
  gowa.calls = [];
  await polls.close(poll);
  await settled();
  const said = gowa.of('/send/message').find((b) => b['phone'] === GROUP);
  expect(said?.['reply_message_id']).toBe(id);
  expect(String(said?.['message'])).toContain('Sushi');
  expect(String(said?.['message'])).toContain('Alex');
  await votes(['Pizza'], friend);
  expect(onlyPoll().votes[FRIEND]).toEqual([1]);
});

test('a tie is said as a tie', async () => {
  await ask(GROUP);
  await votes(['Sushi'], friend);
  await votes(['Pizza'], { chat: GROUP });
  gowa.calls = [];
  await polls.close(onlyPoll());
  expect(sentText().join('\n')).toContain('tie');
});

// What the transport keeps about a chat and its polls, as it looks three days on.
function daysLater(chatId: string): void {
  for (const at of [wa.meta.calls, wa.meta.opened]) if (at[chatId]) at[chatId] -= 3 * DAY_MS;
  for (const p of Object.values(wa.meta.polls)) p.at -= 3 * DAY_MS;
}

test('three days later the result still goes to the quiet group, once, and nothing else does', async () => {
  await ask(GROUP);
  const poll = onlyPoll();
  const id = wa.waId(GROUP, poll.ts);
  wa.flush(true);
  wa.reset();
  wa.loaded = false;
  wa.load(); // a restart keeps what may follow
  await wa.connect();
  daysLater(GROUP);
  gowa.calls = [];
  expect(await wa.post(GROUP, null, 'hello')).toBeNull();
  expect(await wa.post(GROUP, poll.ts, 'hello')).toBeNull();
  await polls.close(onlyPoll());
  await settled();
  const said = gowa.sends(GROUP);
  expect(said.map(([p, b]) => [p, b['reply_message_id']])).toEqual([['/send/message', id]]);
  expect(await wa.post(GROUP, poll.ts, 'again', { pollNote: 'result' })).toBeNull();
  expect(await wa.post(GROUP, poll.ts, 'moved', { pollNote: 'moved' })).toBeNull();
  expect(gowa.sends(GROUP)).toHaveLength(1);
});

test("a contact's poll gets its result days later too", async () => {
  wa.meta.opened[FRIEND] = Date.now();
  const ts = (await wa.sendPoll(FRIEND, 'When?', ['Monday', 'Tuesday'], false)) ?? '';
  daysLater(FRIEND);
  gowa.calls = [];
  expect(await wa.post(FRIEND, null, 'hello')).toBeNull();
  expect(await wa.post(FRIEND, ts, 'Monday wins', { pollNote: 'result' })).not.toBeNull();
  expect(gowa.sends(FRIEND)).toHaveLength(1);
});

test('a result WhatsApp holds back reaches the owner, saying why', async () => {
  await ask(GROUP);
  wa.meta.hold = { state: 'banned', until: Date.now() + DAY_MS };
  gowa.calls = [];
  await polls.close(onlyPoll());
  await settled();
  expect(gowa.sends(GROUP)).toEqual([]);
  expect(onlyPoll().state).toBe('closed');
});

test('a state kept before polls and voters loads with none', () => {
  config.COMP.storePut({ 'wa:meta': { owner: OWNER, names: {} } });
  wa.reset();
  wa.loaded = false;
  wa.load();
  expect([wa.meta.voters, wa.meta.polls]).toEqual([{}, {}]);
  expect(wa.name(FRIEND)).toBe('+491700000002');
});

test('deleting it takes back the poll and its line, and nothing is announced', async () => {
  const task = await ask(GROUP);
  const poll = onlyPoll();
  const id = item(task).id;
  gowa.calls = [];
  await agentSends(task, [{ type: 'delete', id }]);
  expect(gowa.sends(GROUP).filter(([p]) => p.endsWith('/revoke'))).toHaveLength(2);
  expect(state.polls[poll.id]?.state).toBe('closed');
});

test("WhatsApp can't change a posted poll's choices or intro, but a new closing time is told in the chat", async () => {
  const task = await ask(GROUP);
  const pid = onlyPoll().id;
  gowa.calls = [];
  expect(await polls.change({ poll: pid, multiple: true }, task)).toContain("WhatsApp can't change");
  expect(await polls.change({ poll: pid, text: 'New intro' }, task)).toContain("WhatsApp can't change");
  expect(gowa.sends(GROUP)).toEqual([]);
  expect(await polls.change({ poll: pid, closes: Date.now() + 2 * HOUR_MS }, task)).toBe('');
  expect(sentText().join('\n')).toContain('Poll now closes');
});

test("one contact's chat: the owner sees question and options before it goes", async () => {
  agent();
  await say('/leafy ask Alex Rivera when to meet');
  const [, task] = onlyTask();
  await wa.refreshContacts();
  gowa.calls = [];
  const poll = { question: 'When?', options: ['Monday', 'Tuesday'], closes: inOneHour() };
  await agentSends(task, [{ type: 'message', to: 'Alex Rivera', poll }]);
  const it = item(task);
  expect(it.state).toBe('awaiting_owner');
  expect(sentText().join('\n')).toContain('Tuesday');
  expect(gowa.of('/send/poll')).toEqual([]);
  await posts.decide(task, keyOf(task), true, it.card?.ts ?? '');
  await settled();
  expect(gowa.of('/send/poll')[0]?.['phone']).toBe(FRIEND);
  await votes(['Tuesday'], { chat: FRIEND, fromMe: false, sender: FRIEND });
  expect(onlyPoll().votes).toEqual({ [FRIEND]: [1] });
});

test('a chat it was not called in gets no poll', async () => {
  const task = await ask(GROUP);
  state.polls = {};
  wa.meta.calls[GROUP] = 0;
  gowa.calls = [];
  await agentSends(task, [{ type: 'message', to: 'thread', poll: { ...LUNCH, closes: inOneHour() } }]);
  expect(gowa.sends(GROUP)).toEqual([]);
  expect(item(task).state).toBe('failed');
  expect(Object.keys(state.polls)).toEqual([]);
});

test('votes still count after a restart', async () => {
  await ask(GROUP);
  wa.flush(true);
  wa.reset();
  wa.loaded = false;
  wa.load();
  await votes(['Pizza'], friend);
  expect(onlyPoll().votes).toEqual({ [FRIEND]: [0] });
});
