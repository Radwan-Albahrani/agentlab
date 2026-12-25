// What becomes of an old chat: each rule of its own, then chats with chats under and above them.
import { expect, test } from 'bun:test';
import { NO_CHAT_CLEANUP, type ChatCleanup } from '@agentlab/core/chat-cleanup';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { inOrder, verdicts, type RetentionChat } from '#backend/src/features/cleanup/utils/retention.ts';
import { EVERY_CHAT_CLEANUP } from '#tests/backend/support/host/helpers.ts';

const NOW = Date.parse('2026-11-15T12:00:00Z');
const ago = (days: number): number => NOW - days * DAY_MS;

const chat = (id: string, over: Partial<RetentionChat> = {}): RetentionChat => ({
  id,
  parents: [],
  origin: 'agentlab',
  sideChat: false,
  quietSince: ago(40),
  pinned: false,
  archived: false,
  hold: '',
  ...over,
});
const helper = (id: string, parent: string, over: Partial<RetentionChat> = {}): RetentionChat =>
  chat(id, { origin: 'helper', parents: [parent], quietSince: ago(8), ...over });

const found = (...chats: RetentionChat[]): Record<string, string> => switched(EVERY_CHAT_CLEANUP, ...chats);
const switched = (on: ChatCleanup, ...chats: RetentionChat[]): Record<string, string> =>
  Object.fromEntries([...verdicts(chats, NOW, on)].map(([id, v]) => [id, v.act === 'keep' ? v.why : v.act]));
const alone = (over: Partial<RetentionChat>): string | undefined => found(chat('a', over))['a'];

test("a helper's chat is deleted a week after it went quiet", () => {
  expect(alone({ origin: 'helper', quietSince: ago(8) })).toBe('delete');
  expect(alone({ origin: 'helper', quietSince: ago(6) })).toBe('recent');
});

test("a review's chat is deleted a week after it went quiet", () => {
  expect(alone({ origin: 'review', quietSince: ago(8) })).toBe('delete');
  expect(alone({ origin: 'review', quietSince: ago(6) })).toBe('recent');
});

test('a chat agentlab started is deleted a month after it went quiet, archived or not', () => {
  expect(alone({ quietSince: ago(31) })).toBe('delete');
  expect(alone({ quietSince: ago(31), archived: true })).toBe('delete');
  expect(alone({ quietSince: ago(29) })).toBe('recent');
});

test("a person's chat, or one nobody can place, is archived after a month and never deleted", () => {
  expect(alone({ origin: 'person', quietSince: ago(31) })).toBe('archive');
  expect(alone({ origin: 'person', quietSince: ago(4000) })).toBe('archive');
  expect(alone({ origin: 'person', quietSince: ago(29) })).toBe('recent');
  expect(alone({ origin: 'person', archived: true })).toBe('already archived');
});

test('a pinned chat stays', () => {
  expect(alone({ pinned: true })).toBe('pinned');
  expect(alone({ origin: 'person', pinned: true })).toBe('pinned');
});

test('a chat whose work is not over stays, whatever its age', () => {
  for (const why of [
    'running',
    'waiting on you',
    'pull request open',
    'watch not over',
    'Docket run not done',
    'companion task open',
    "its companion can't be read",
  ])
    for (const origin of ['helper', 'agentlab', 'person'] as const)
      expect(alone({ origin, hold: why, quietSince: ago(400) })).toBe(why);
});

test('a chat whose last activity is unknown stays', () => {
  expect(alone({ quietSince: 0 })).toBe('last activity unknown');
});

test('a helper stays while any chat above it is not over', () => {
  const chats = [
    chat('top', { origin: 'person', quietSince: ago(1), hold: 'running' }),
    helper('mid', 'top'),
    helper('low', 'mid'),
  ];
  expect(found(...chats)).toEqual({ top: 'running', mid: 'its parent: running', low: 'its parent: running' });
  // a parent that is only recent, or pinned, does not keep its helpers
  expect(found(chat('top', { pinned: true }), helper('mid', 'top'))['mid']).toBe('delete');
});

test('no chat is deleted while a chat under it stays', () => {
  expect(found(chat('lead'), helper('h', 'lead', { quietSince: ago(2) }))).toEqual({
    lead: 'a chat under it stays',
    h: 'recent',
  });
  // a person's fork is only archived, so what it was forked from stays
  expect(found(chat('lead'), chat('fork', { origin: 'person', parents: ['lead'] }))).toEqual({
    lead: 'a chat under it stays',
    fork: 'archive',
  });
  expect(found(chat('lead'), helper('h', 'lead'))).toEqual({ lead: 'delete', h: 'delete' });
});

test('a chat is not archived over a side chat that must stay', () => {
  const lead = chat('lead', { origin: 'person' });
  const side = { origin: 'person', parents: ['lead'], sideChat: true } as const;
  expect(found(lead, chat('s', { ...side, pinned: true }))['lead']).toBe('a chat under it stays');
  expect(found(lead, chat('s', { ...side, archived: true }))['lead']).toBe('archive');
  expect(found(lead, chat('s', side))['lead']).toBe('archive');
});

test('a loop in the lineage keeps its chats', () => {
  const got = found(chat('a', { parents: ['b'] }), chat('b', { parents: ['a'] }));
  expect(Object.values(got)).toContain('a chat under it stays');
});

test('chats under others are acted on first', () => {
  const chats = [chat('lead'), helper('h', 'lead'), helper('deep', 'h'), chat('kept', { pinned: true })];
  expect(inOrder(chats, verdicts(chats, NOW, EVERY_CHAT_CLEANUP)).map((t) => t.chat.id)).toEqual(['deep', 'h', 'lead']);
});

test('each switch lets its own kind of chat go and no other', () => {
  const chats = () => (['helper', 'review', 'agentlab', 'person'] as const).map((origin) => chat(origin, { origin }));
  const off = 'turned off';
  const all = { helper: off, review: off, agentlab: off, person: off };
  expect(switched(NO_CHAT_CLEANUP, ...chats())).toEqual(all);
  expect(switched({ ...NO_CHAT_CLEANUP, copies: true, files: true }, ...chats())).toEqual(all);
  for (const [which, origin, act] of [
    ['helpers', 'helper', 'delete'],
    ['reviews', 'review', 'delete'],
    ['started', 'agentlab', 'delete'],
    ['own', 'person', 'archive'],
  ] as const)
    expect(switched({ ...NO_CHAT_CLEANUP, [which]: true }, ...chats())).toEqual({ ...all, [origin]: act });
});

test('a chat of a kind turned off keeps what it was started by, and holds its helpers only while not over', () => {
  const helpers = { ...NO_CHAT_CLEANUP, helpers: true };
  expect(switched(helpers, chat('lead'), helper('h', 'lead'))).toEqual({ lead: 'turned off', h: 'delete' });
  expect(switched(helpers, chat('lead', { hold: 'running' }), helper('h', 'lead'))['h']).toBe('its parent: running');
  // deleting the lead would take the helper with it
  const started = { ...NO_CHAT_CLEANUP, started: true };
  expect(switched(started, chat('lead'), helper('h', 'lead'))).toEqual({
    lead: 'a chat under it stays',
    h: 'turned off',
  });
});
