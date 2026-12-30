// "/leafy /assign shop" on WhatsApp: in a person's chat it is about them, and only the owner's self chat hears of it.
import { agent, freshWa, hear, inTheirChat, messages, onlyTask, say, setSettings, wa } from './harness.ts';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { bridgeClient as t3, projects } from '#backend/src/features/chats/index.ts';
import { config } from '#tests/backend/support/companion/env.ts';
import { state } from '#backend/src/features/tasks/index.ts';
import { FRIEND, GROUP, OWNER, payload } from '@agentlab/platform/chat/whatsapp/fake';

const SHOP = '/workspace/shop';
const PLATFORM = '/workspace/platform';

// the settings these tests change, the rest at their defaults
const settings = (values: Record<string, unknown> = {}): void => {
  setSettings({ default_project: PLATFORM, ...values });
};

beforeEach(async () => {
  await freshWa();
  await wa.refreshContacts(); // FRIEND is saved as "Alex Rivera"
  projects.useProfiles(
    () =>
      new Map(
        ['platform', 'shop'].map((name) => [
          name,
          { title: name, root: `/workspace/${name}`, names: new Set([name]), vocab: new Set<string>() },
        ]),
      ),
  );
  settings({ person_projects: {} });
});
afterEach(() => {
  projects.useProfiles(null);
  t3.useFetch(undefined);
});

// what reached the owner's own chat
const told = (): string =>
  messages(OWNER)
    .map((m) => String(m['message']))
    .join('\n');
const theirs = (text: string): Promise<void> => hear(payload(text, { chat: FRIEND, fromMe: false, sender: FRIEND }));

test("the owner's /assign in a person's chat is about them, and only the owner hears of it", async () => {
  const log = agent();
  await say('/leafy /assign shop', { chat: FRIEND });
  expect(config.stored('person_projects')).toEqual({ [FRIEND]: SHOP });
  expect(told()).toContain("Alex Rivera's requests now open in shop. Alex Rivera can't ask me for things yet.");
  expect(inTheirChat(FRIEND)).toEqual([['react', '✅']]);
  expect(log.started).toEqual([]);
  expect(Object.keys(state.tasks)).toEqual([]);
});

test('one that was not done is marked with a warning there', async () => {
  agent();
  await say('/leafy /assign attic', { chat: FRIEND });
  expect(inTheirChat(FRIEND)).toEqual([['react', '⚠️']]);
  expect(config.stored('person_projects')).toEqual({});
});

test('in the owner’s own chat the answer is there and nothing is reacted', async () => {
  agent();
  await say('/leafy /assign shop', { chat: OWNER });
  expect(inTheirChat(OWNER).filter(([kind]) => kind === 'react')).toEqual([]);
});

test('their next ask starts in that project', async () => {
  settings({ access: [FRIEND] });
  const log = agent();
  await say('/leafy $assign shop', { chat: FRIEND });
  await theirs('/leafy the totals look wrong');
  expect(log.started.map(([project]) => project)).toEqual([SHOP]);
  expect(onlyTask()[1].route).toEqual({ project: SHOP, by: 'person', why: "Alex's requests go to shop" });
});

test("the owner's ask in their one-to-one chat starts in their project, in a group it does not", async () => {
  settings({ person_projects: { [FRIEND]: SHOP } });
  const log = agent();
  await say('/leafy read AGENTS.md and pick up the next task', { chat: FRIEND });
  await say('/leafy what is the weather', { chat: GROUP });
  expect(log.started.map(([project]) => project)).toEqual([SHOP, PLATFORM]);
});

test('a project the owner names still wins there', async () => {
  settings({ person_projects: { [FRIEND]: SHOP } });
  const log = agent();
  await say('/leafy in the platform project, pick up the next task', { chat: FRIEND });
  expect(log.started.map(([project]) => project)).toEqual([PLATFORM]);
  expect(onlyTask()[1].route.by).toBe('named');
});

test('in a group it takes a mention', async () => {
  agent();
  await say('/leafy /assign shop', { chat: GROUP });
  expect(told()).toContain("Say who it's for");
  await say(`/leafy /assign @${FRIEND.split('@')[0]} shop`, { chat: GROUP });
  expect(config.stored('person_projects')).toEqual({ [FRIEND]: SHOP });
  expect(inTheirChat(GROUP)).toEqual([
    ['react', '⚠️'],
    ['react', '✅'],
  ]);
});

test('it is done while their turn runs, and the chat that exists stays where it was', async () => {
  settings({ access: [FRIEND] });
  const log = agent();
  await theirs('/leafy the totals look wrong');
  const sent = log.sent.length;
  await say('/leafy /assign shop', { chat: FRIEND });
  expect(config.stored('person_projects')).toEqual({ [FRIEND]: SHOP });
  expect([log.started.length, log.sent.length]).toEqual([1, sent]);
  expect(onlyTask()[1].route.project).toBe(PLATFORM);
});
