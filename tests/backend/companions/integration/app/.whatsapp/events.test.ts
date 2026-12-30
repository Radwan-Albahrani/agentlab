// WhatsApp's events through the agent's outbox to the fake bridge, and read back with who is coming.
import { agent, agentSends, freshWa, gowa, onlyTask, say, wa } from './harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { posts } from '#backend/src/features/posts/index.ts';
import { ledger, settled, type Item, type Task } from '#backend/src/features/tasks/index.ts';
import { FRIEND, GROUP, IDRIS, OWNER, payload } from '@agentlab/platform/chat/whatsapp/fake';

const START = new Date(Date.now() + 7 * 86_400_000).toISOString().replace(/\.\d+/, '');
const SECONDS = Date.parse(START) / 1000;
const GAMES = { name: 'Board games', start: START, place: { name: "Sam's place" }, reminder: 60 };
const KEPT = { name: 'Board games', start_time: SECONDS, location: { name: "Sam's place" } };
const STRANGER = '491700000099@s.whatsapp.net';

beforeEach(async () => {
  await freshWa();
  await wa.refreshContacts();
});

// A task the owner started in `chat`, then the agent's items.
async function outbox(items: Record<string, unknown>[], chat = OWNER): Promise<Task> {
  agent();
  await say('/leafy make it', { chat });
  const [, task] = onlyTask();
  gowa.calls = [];
  await agentSends(task, items);
  await settled();
  return task;
}

const last = (task: Task): Item =>
  ledger.items(task).findLast((i) => i.kind === 'message' || i.kind === 'edit') as Item;

test('an event goes as an event, unsigned, and is changed and cancelled by its id', async () => {
  const task = await outbox([{ type: 'message', to: 'thread', event: GAMES }]);
  expect(gowa.sends(OWNER)).toHaveLength(1);
  expect(gowa.of('/send/event')[0]).toEqual({
    phone: OWNER,
    name: 'Board games',
    start_time: SECONDS,
    location: { name: "Sam's place" },
    reminder_offset_sec: 3600,
  });
  expect(last(task).state).toBe('sent');
  const id = last(task).id;
  gowa.calls = [];
  await agentSends(task, [{ type: 'edit', id, event: { ...GAMES, cancelled: true } }]);
  await settled();
  // like any change of a message sent to a private chat, it waits for the owner
  const [k] = onlyTask();
  await posts.decide(task, k, true, last(task).card?.ts ?? '');
  await settled();
  expect(last(task).state).toBe('sent');
  const changed = gowa.sends(OWNER).filter(([path]) => /^\/message\/.+\/event$/.test(path));
  expect(changed.map(([, body]) => body['canceled'])).toEqual([true]);
});

test('an event in a group the owner called it from waits for nothing and needs no words', async () => {
  const task = await outbox([{ type: 'message', to: 'thread', event: GAMES }], GROUP);
  expect(gowa.of('/send/event')).toHaveLength(1);
  expect(last(task).text).toContain('📅 Event: Board games');
});

test('a bad event is refused with why, and an edit keeps an event an event', async () => {
  const task = await outbox([{ type: 'message', to: 'thread', event: { ...GAMES, start: '2020-01-01T16:00:00Z' } }]);
  const refused = async (item: Record<string, unknown>, why: string): Promise<void> => {
    await agentSends(task, [item]);
    await settled();
    expect(last(task).state).toBe('refused');
    expect(last(task).note).toContain(why);
  };
  expect(last(task).note).toContain('in the past');
  await refused({ type: 'message', to: 'thread', event: { ...GAMES, start: '2027-01-02 16:00' } }, 'wrong: start');
  await refused({ type: 'message', to: 'thread', text: 'Come', event: GAMES }, 'a message of its own');
  await agentSends(task, [{ type: 'message', to: 'thread', event: GAMES }]);
  await settled();
  await refused({ type: 'edit', id: last(task).id, text: 'Later' }, 'that message is an event');
  expect(gowa.of('/send/event')).toHaveLength(1);
});

test('an event for someone else waits for the owner, who sees it whole', async () => {
  const task = await outbox([{ type: 'message', to: 'Alex Rivera', event: GAMES }]);
  expect(last(task).state).toBe('awaiting_owner');
  expect(last(task).md).toContain("Where: Sam's place");
  expect(gowa.of('/send/event')).toHaveLength(0);
  const [k] = onlyTask();
  await posts.decide(task, k, true, last(task).card?.ts ?? '');
  await settled();
  expect(gowa.of('/send/event')[0]).toMatchObject({ phone: FRIEND, name: 'Board games' });
});

test('the upstream bridge fails an event with a plain reason', async () => {
  gowa.stock = true;
  const task = await outbox([{ type: 'message', to: 'thread', event: GAMES }]);
  expect(last(task).state).toBe('failed');
  expect(last(task).note).toContain("this WhatsApp bridge can't send events yet");
});

test('a reply to an event reads it with who is coming, by name and never by number', async () => {
  const log = agent();
  gowa.events = {
    EVT1: {
      event: KEPT,
      creator: FRIEND,
      complete: true,
      answers: [
        { jid: FRIEND, response: 'going', guests: 1 },
        { jid: STRANGER, response: 'maybe' },
      ],
      members: [OWNER, FRIEND, IDRIS, STRANGER],
    },
  };
  await say('/leafy who is coming?', {
    chat: GROUP,
    replied_to_id: 'EVT1',
    replied_to_sender: FRIEND,
    quoted_event: { id: 'EVT1', event: KEPT },
  });
  const told = log.started[0]?.[2] ?? '';
  expect(told).toContain('📅 Event: Board games');
  expect(told).toContain('Made by: Alex Rivera');
  expect(told).toContain('Going (1): Alex Rivera (+1 guests)');
  expect(told).toContain('Maybe (1): a contact with no saved name');
  expect(told).toContain('Not answered yet (2)');
  expect(told).toContain('Idris Haddad');
  expect(told).not.toContain('4917');
  expect(told).not.toContain('could not be downloaded');
});

test("answers missing are asked of the phone, and what can't be had is said to be incomplete", async () => {
  const log = agent();
  gowa.inHistory = { EVT2: { event: KEPT, creator: FRIEND, complete: false, answers: [] } };
  await say('/leafy who is coming?', {
    chat: GROUP,
    replied_to_id: 'EVT2',
    replied_to_sender: FRIEND,
    quoted_event: { id: 'EVT2', event: KEPT },
  });
  expect(gowa.of('/event/EVT2/history')).toMatchObject([{ phone: GROUP, creator: FRIEND }]);
  expect(log.started[0]?.[2]).toContain('Some answers may be missing');
  expect(log.started[0]?.[2]).toContain('Going (1): Alex Rivera'); // who made it is going, as WhatsApp shows
});

test('an invite is read with its guest list from WhatsApp, or says it could not be', async () => {
  const log = agent();
  const ask = async (id: string, invite: string): Promise<string> => {
    const event = { ...KEPT, invite_id: invite };
    const reply = { replied_to_id: id, replied_to_sender: FRIEND, quoted_event: { id, event } };
    await say('/leafy who is coming?', { chat: GROUP, ...reply });
    expect(gowa.of(`/event/${id}/history`)).toHaveLength(0);
    return log.started.at(-1)?.[2] ?? '';
  };
  gowa.events = {
    EVT3: {
      event: { ...KEPT, invite_id: '77' },
      creator: FRIEND,
      invited: true,
      complete: true,
      answers: [
        { jid: FRIEND, response: 'going' },
        { jid: STRANGER, name: 'Noah', response: 'maybe' },
        { jid: IDRIS, response: 'no_answer' },
      ],
    },
  };
  const read = await ask('EVT3', '77');
  expect(gowa.of('/event/EVT3')).toMatchObject([{ invite: '77' }]);
  expect(read).toContain('Going (1): Alex Rivera');
  expect(read).toContain('Maybe (1): Noah');
  expect(read).toContain('Not answered yet (1): Idris Haddad');

  gowa.events = {
    EVT4: { event: { ...KEPT, invite_id: '78' }, complete: false, answers: [], unread: 'failed' },
    EVT6: { event: null, complete: false, answers: [], unread: 'gone' },
  };
  for (const [id, why] of [
    ['EVT4', 'who is coming is unknown'],
    ['EVT5', 'who is coming is unknown'],
    ['EVT6', 'no longer invited'],
  ] as const) {
    const unread = await ask(id, '78');
    expect(unread).toContain('📅 Event: Board games');
    expect(unread).toContain(why);
    expect(unread).not.toContain('Going (');
  }
});

test('an answer to an event and a change of one are no messages and no calls', async () => {
  const log = agent();
  for (const extra of [{ event_answer: { event_id: 'EVT1' } }, { event_update: { event_id: 'EVT1' } }]) {
    await wa.handleEvent({
      event: 'message',
      device_id: 'x',
      session_id: 'leafy',
      payload: payload('/leafy hi', { chat: GROUP, ...extra }),
    });
  }
  await settled();
  expect(log.started).toHaveLength(0);
});
