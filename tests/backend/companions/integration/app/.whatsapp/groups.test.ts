// WhatsApp group changes through the agent's outbox to the fake bridge: each waits for the owner's yes.
import { agent, agentSends, freshWa, gowa, hear, onlyTask, say, setSettings, wa } from './harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { posts } from '#backend/src/features/posts/index.ts';
import { ledger, settled, type Item, type Task } from '#backend/src/features/tasks/index.ts';
import { FRIEND, GROUP, OWNER, payload } from '@agentlab/platform/chat/whatsapp/fake';
import type { GroupChange } from '@agentlab/core/channels';

const IDRIS = '491700000003';

beforeEach(async () => {
  await freshWa();
  await wa.refreshContacts();
});

const last = (task: Task): Item =>
  ledger.items(task).findLast((i) => i.kind === 'message' || i.kind === 'edit') as Item;

const changes = (): string[] =>
  gowa.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/group')).map((c) => c.path);

async function outbox(items: Record<string, unknown>[]): Promise<Task> {
  agent();
  await say('/leafy sort out the group', { chat: OWNER });
  const [, task] = onlyTask();
  gowa.calls = [];
  await agentSends(task, items);
  await settled();
  return task;
}

async function decide(task: Task, yes: boolean): Promise<void> {
  const [k] = onlyTask();
  await posts.decide(task, k, yes, last(task).card?.ts ?? '');
  await settled();
}

const group = (action: string, more: Record<string, unknown>): Record<string, unknown> => ({
  type: 'group',
  action,
  ...more,
});

test('a new group waits for the owner even in their own turn, then can be messaged by name', async () => {
  const task = await outbox([group('create', { name: 'Trip', people: ['Alex Rivera', 'Idris Haddad'] })]);
  expect(last(task).state).toBe('awaiting_owner');
  expect(last(task).md).toContain('Create the group "Trip" with Alex Rivera and Idris Haddad');
  expect(changes()).toEqual([]);
  await decide(task, true);
  expect(gowa.of('/group')).toEqual([{ title: 'Trip', participants: ['491700000002', IDRIS] }]);
  expect(last(task).state).toBe('sent');
  expect(last(task).note).toBe('Created the group "Trip" with Alex Rivera and Idris Haddad');

  gowa.calls = [];
  await agentSends(task, [{ type: 'message', to: '#Trip', text: 'Welcome!' }]);
  await settled();
  expect(last(task).state).toBe('awaiting_owner');
  await decide(task, true);
  expect(last(task).state).toBe('sent');
  const made = String(gowa.groups.at(-1)?.['jid']);
  const [welcome, ...more] = gowa.sends(made).map(([, body]) => String(body['message']));
  expect(welcome).toContain('Welcome!');
  expect(more).toEqual([]);
});

test('a message to a group it did not make is still refused', async () => {
  const task = await outbox([{ type: 'message', to: '#Team', text: 'Hi' }]);
  expect(last(task).state).toBe('refused');
  expect(gowa.sends(GROUP)).toEqual([]);
});

test('someone whose privacy settings refuse is reported as not added, with no invite', async () => {
  gowa.refuses = new Set([IDRIS]);
  const task = await outbox([group('add', { group: 'Team', people: ['Idris Haddad', 'Sara Khan'] })]);
  expect(last(task).md).toContain('Add Idris Haddad and Sara Khan to "Team"');
  await decide(task, true);
  expect(gowa.of('/group/participants').at(-2)).toEqual({ group_id: GROUP, participants: [IDRIS, '491700000004'] });
  expect(last(task).note).toBe(
    'Added Sara Khan to "Team". Not added: Idris Haddad (their privacy settings only let them be invited)',
  );
});

test('people are removed and a group renamed', async () => {
  const task = await outbox([group('remove', { group: 'team', people: ['Alex Rivera'] })]);
  expect(last(task).md).toContain('Remove Alex Rivera from "Team"');
  await decide(task, true);
  expect(last(task).note).toBe('Removed Alex Rivera from "Team"');

  await agentSends(task, [group('rename', { group: 'Team', name: 'Team 2027' })]);
  await settled();
  expect(last(task).md).toContain('Rename "Team" to "Team 2027"');
  await decide(task, true);
  expect(gowa.of('/group/name')).toEqual([{ group_id: GROUP, name: 'Team 2027' }]);
  expect(last(task).note).toBe('Renamed "Team" to "Team 2027"');
});

test('what cannot be done is refused with why, before the owner is asked', async () => {
  const task = await outbox([group('add', { group: 'Team', people: ['Noah'] })]);
  const refused = async (item: Record<string, unknown>, why: string): Promise<void> => {
    await agentSends(task, [item]);
    await settled();
    expect(last(task).state).toBe('refused');
    expect(last(task).note).toContain(why);
    expect(last(task).note).not.toContain('4917');
  };
  expect(last(task).note).toContain('Nobody in your WhatsApp contacts is called "Noah"');
  await refused(group('add', { group: 'Team', people: ['Sara'] }), 'Sara Khan');
  await refused(group('add', { group: 'Team', people: ['Alex Rivera'] }), 'already in "Team": Alex Rivera');
  await refused(group('remove', { group: 'Team', people: ['Idris Haddad'] }), 'not in "Team": Idris Haddad');
  await refused(group('create', { name: 'Team', people: ['Idris Haddad'] }), 'already have a group called "Team"');
  await refused(group('add', { group: 'Nope', people: ['Idris Haddad'] }), 'no WhatsApp group called "Nope"');
  await refused(group('create', { name: 'x'.repeat(26), people: ['Idris Haddad'] }), 'at most 25 characters');
  await refused(group('create', { name: 'Trip', people: Array.from({ length: 21 }, (_, i) => `P${i}`) }), 'at most 20');
  await refused(
    group('create', { name: 'Trip', people: ['Alex Rivera'], on: 'slack' }),
    'only be made or changed on WhatsApp',
  );
  await refused(group('leave', { group: 'Team' }), '"action" is one of');
  gowa.members[GROUP] = [{ jid: OWNER, phone_number: '491700000001', is_admin: false }];
  await refused(group('add', { group: 'Team', people: ['Idris Haddad'] }), 'you are not an admin of "Team"');
  expect(changes()).toEqual([]);
});

test("the owner's no changes nothing", async () => {
  const task = await outbox([group('create', { name: 'Trip', people: ['Alex Rivera'] })]);
  await decide(task, false);
  expect(last(task).state).toBe('rejected');
  expect(changes()).toEqual([]);
});

test("someone else can't ask for a group change, nor learn from it which groups there are", async () => {
  setSettings({ access: [FRIEND] });
  agent();
  await hear(payload('/leafy make a group with Idris', { chat: FRIEND, fromMe: false, sender: FRIEND }));
  const [, task] = onlyTask();
  gowa.calls = [];
  for (const name of ['Team', 'Nope']) {
    await agentSends(task, [group('add', { group: name, people: ['Idris Haddad'] })]);
    await settled();
    expect(last(task).state).toBe('refused');
    expect(last(task).note).toBe("only the owner can ask for a group change: it wasn't asked by them");
  }
  expect(changes()).toEqual([]);
});

test('a change is made once, whatever became of it', async () => {
  gowa.fail = { '/group': [[500, 'timed out']] };
  const task = await outbox([group('create', { name: 'Trip', people: ['Alex Rivera'] })]);
  await decide(task, true);
  expect(last(task).state).toBe('failed');
  expect(last(task).note).toContain('check WhatsApp before asking again');
  gowa.calls = [];
  // the same change handed over again, as after a crash in the middle of it
  expect(await wa.changeGroup(last(task).change?.['resolved'] as GroupChange)).toBeNull();
  expect(changes()).toEqual([]);
  expect(wa.lastError()).toContain('not done again');
});

test('at most ten changes a day', async () => {
  wa.meta.groupChanges = Array.from({ length: 10 }, (_, i) => [`old${i}`, Date.now()]);
  const task = await outbox([group('create', { name: 'Trip', people: ['Alex Rivera'] })]);
  await decide(task, true);
  expect(last(task).state).toBe('failed');
  expect(last(task).note).toContain('at most 10 group changes a day');
  expect(changes()).toEqual([]);
});
