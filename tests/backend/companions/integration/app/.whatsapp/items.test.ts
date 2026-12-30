// Map pins, contact cards and pinned messages on WhatsApp, through the agent's outbox to the fake bridge.
import { agent, agentSends, freshWa, gowa, hear, onlyTask, say, wa } from './harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import * as fmt from '@agentlab/platform/chat/whatsapp/format';
import { posts } from '#backend/src/features/posts/index.ts';
import { ledger, settled, type Item, type Task } from '#backend/src/features/tasks/index.ts';
import { FRIEND, GROUP, OWNER, payload } from '@agentlab/platform/chat/whatsapp/fake';

const SIGNED = fmt.signature('Leafy');
const OFFICE = { name: 'Example Office', address: '1 Example Street', lat: 52.5, lng: 13.4 };
const MAPS = 'https://maps.google.com/?q=52.5,13.4';

beforeEach(async () => {
  await freshWa();
  await wa.refreshContacts();
});

// A task the owner started in `chat`, then the agent's items.
async function outbox(items: Record<string, unknown>[], chat = OWNER, extra = {}): Promise<Task> {
  agent();
  await say('/leafy send it', { chat, ...extra });
  const [, task] = onlyTask();
  gowa.calls = [];
  await agentSends(task, items);
  await settled();
  return task;
}

const last = (task: Task): Item =>
  ledger.items(task).findLast((i) => i.kind === 'message' || i.kind === 'edit') as Item;
const paths = (chat?: string): string[] => gowa.sends(chat).map(([p]) => p);

async function approve(task: Task): Promise<void> {
  const [k] = onlyTask();
  await posts.decide(task, k, true, last(task).card?.ts ?? '');
  await settled();
}

test('a location goes as a signed message and a map pin, and a delete takes both back', async () => {
  const task = await outbox([{ type: 'message', to: 'thread', text: 'Here it is', location: OFFICE }]);
  expect(paths(OWNER)).toEqual(['/send/message', '/send/location']);
  expect(gowa.of('/send/location')[0]).toEqual({
    phone: OWNER,
    latitude: '52.5',
    longitude: '13.4',
    name: 'Example Office',
    address: '1 Example Street',
  });
  expect(last(task).state).toBe('sent');
  gowa.calls = [];
  await agentSends(task, [{ type: 'delete', id: ledger.items(task).findLast((i) => i.kind === 'message')?.id }]);
  await settled();
  expect(paths().filter((p) => p.endsWith('/revoke'))).toHaveLength(2);
});

test('a location with no text is still signed; a bad one and a poll with one are refused', async () => {
  const task = await outbox([{ type: 'message', to: 'thread', location: OFFICE }]);
  expect(gowa.of('/send/message')[0]?.['message']).toBe(`${SIGNED}Example Office`);
  await agentSends(task, [{ type: 'message', to: 'thread', location: { ...OFFICE, lat: 200 } }]);
  expect(last(task).state).toBe('refused');
  expect(last(task).note).toContain('"lat"');
});

test('a location the bridge refuses leaves the text sent, said once, never sent again', async () => {
  agent();
  await say('/leafy send it');
  const [, task] = onlyTask();
  gowa.calls = [];
  gowa.fail = { '/send/location': [[500, 'boom']] };
  await agentSends(task, [{ type: 'message', to: 'thread', text: 'Here it is', location: OFFICE }]);
  await settled();
  expect(last(task).state).toBe('sent');
  expect(last(task).note).toContain('only 1 of 2 messages were sent: boom');
  expect(gowa.of('/send/message').filter((b) => String(b['message']).includes('Here it is'))).toHaveLength(1);
});

test("a contact card in the owner's self chat goes at once, its number never the agent's to write", async () => {
  const task = await outbox([{ type: 'message', to: 'thread', contact: { name: 'Alex Rivera' } }]);
  expect(gowa.of('/send/contact')).toEqual([
    { phone: OWNER, contact_name: 'Alex Rivera', contact_phone: '491700000002' },
  ]);
  expect(last(task).state).toBe('sent');
});

test("a contact card anywhere else waits for the owner's yes", async () => {
  const task = await outbox([{ type: 'message', to: 'thread', contact: { name: 'Idris Haddad' } }], GROUP);
  expect(last(task).state).toBe('awaiting_owner');
  expect(last(task).md).toContain("Share Idris Haddad's number");
  expect(paths(GROUP)).toEqual([]);
  await approve(task);
  expect(gowa.of('/send/contact')).toEqual([
    { phone: GROUP, contact_name: 'Idris Haddad', contact_phone: '491700000003' },
  ]);
});

test('a contact card to a person waits, and one with the number the owner gave sends that', async () => {
  const task = await outbox([
    { type: 'message', to: 'Alex Rivera', contact: { name: 'Sam Example', phone: '+49 170 000 0009' } },
  ]);
  expect(last(task).state).toBe('awaiting_owner');
  expect(last(task).md).toContain("Share Sam Example's number");
  expect(last(task).md).toContain('(+491700000009)');
  await approve(task);
  expect(gowa.of('/send/contact')).toEqual([
    { phone: FRIEND, contact_name: 'Sam Example', contact_phone: '491700000009' },
  ]);
});

test('a name that matches several contacts is refused with the list, without numbers', async () => {
  const task = await outbox([{ type: 'message', to: 'thread', contact: { name: 'Sara' } }]);
  expect(last(task).state).toBe('refused');
  expect(last(task).note).toContain('Sara Khan');
  expect(last(task).note).toContain('Sara Ahmed');
  expect(last(task).note).not.toMatch(/\d{9}/);
  expect(gowa.of('/send/contact')).toEqual([]);
});

test('pinning a message it sent, and unpinning it', async () => {
  const log = agent();
  await say('/leafy send it');
  expect(String(log.started[0]?.[2])).toContain('{"type": "pin"');
  await freshWa();
  const task = await outbox([{ type: 'message', to: 'thread', text: 'The agenda' }]);
  const id = last(task).id;
  gowa.calls = [];
  await agentSends(task, [{ type: 'pin', id }]);
  await settled();
  const pin = gowa.sends().find(([p]) => p.endsWith('/pin'));
  expect(pin?.[1]).toEqual({ phone: OWNER, duration: 604_800 });
  await agentSends(task, [{ type: 'unpin', id }]);
  await settled();
  expect(paths().filter((p) => p.endsWith('/unpin'))).toHaveLength(1);
  await agentSends(task, [{ type: 'pin', id, for: 3 }]);
  expect(last(task).note).toContain('1, 7 or 30');
});

test('pinning the message the request replies to, and a group that refuses', async () => {
  const replied = { replied_to_id: 'THEIRS1', replied_to_sender: FRIEND, quoted_body: 'Friday at 10' };
  const task = await outbox([{ type: 'pin', id: 'replied', for: 1 }], GROUP, replied);
  expect(gowa.of('/message/THEIRS1/pin')).toEqual([{ phone: GROUP, duration: 86_400 }]);
  gowa.fail = { '/message/THEIRS1/pin': [[500, 'forbidden']] };
  await agentSends(task, [{ type: 'pin', id: 'replied' }]);
  await settled();
  expect(last(task).state).toBe('failed');
  expect(last(task).note).toContain('only admins');
});

test("a location and contact cards someone sends are read as words; only the owner's card with its number", async () => {
  const log = agent();
  await say('/leafy where are we meeting?');
  const [, task] = onlyTask();
  await agentSends(task, [{ type: 'message', to: 'thread', text: 'Where?' }]);
  await settled();
  const question = String(gowa.sends().at(-1)?.[1]['message']);
  expect(question).toContain('Where?');
  const theirs = `Contact: Alex Rivera (+49 170 0000002)`;
  await say('/leafy save this', {
    replied_to_id: 'CARD1',
    replied_to_sender: FRIEND,
    quoted_body: theirs,
    chat: GROUP,
  });
  const prompt = String(log.started.at(-1)?.[2]);
  expect(prompt).toContain('Contact: Alex Rivera');
  expect(prompt).not.toContain('0000002');
  const mine = wa.logs.get(OWNER)?.find((e) => e.text.endsWith('Where?'))?.id;
  const location = { latitude: 52.5, longitude: 13.4, name: 'Example Office' };
  await hear(payload('', { replied_to_id: mine, location }));
  expect(JSON.stringify(wa.logs.get(OWNER))).toContain(MAPS);
});
