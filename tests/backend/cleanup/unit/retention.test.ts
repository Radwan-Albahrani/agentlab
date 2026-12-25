// What becomes of an old chat: each kind with each action, then chats with chats under and above them.
import { expect, test } from 'bun:test';
import type { ChatCleanup, ChatRule } from '@agentlab/core/chat-cleanup';
import { CHAT_KINDS } from '@agentlab/core/cleanup-rules';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { inOrder, verdicts, type RetentionChat } from '#backend/src/features/cleanup/utils/retention.ts';
import { chatCleanup, EVERY_CHAT_CLEANUP } from '#tests/backend/support/host/helpers.ts';

const NOW = Date.parse('2026-11-15T12:00:00Z');
const ago = (days: number): number => NOW - days * DAY_MS;

const chat = (id: string, over: Partial<RetentionChat> = {}): RetentionChat => ({
  id,
  parents: [],
  kind: 'runs',
  sideChat: false,
  quietSince: ago(40),
  pinned: false,
  archived: false,
  hold: '',
  ...over,
});
const helper = (id: string, parent: string, over: Partial<RetentionChat> = {}): RetentionChat =>
  chat(id, { kind: 'helpers', parents: [parent], quietSince: ago(8), ...over });

const found = (...chats: RetentionChat[]): Record<string, string> => switched(EVERY_CHAT_CLEANUP, ...chats);
const switched = (rules: ChatCleanup, ...chats: RetentionChat[]): Record<string, string> =>
  Object.fromEntries([...verdicts(chats, NOW, rules)].map(([id, v]) => [id, v.act === 'keep' ? v.why : v.act]));
const alone = (over: Partial<RetentionChat>): string | undefined => found(chat('a', over))['a'];
const all = (rule: ChatRule): ChatCleanup =>
  chatCleanup(Object.fromEntries(CHAT_KINDS.map((kind) => [kind, rule])) as ChatCleanup['chats']);

test('each kind of chat is kept, archived or deleted as set, after its own days, and only that kind', () => {
  const every = () => CHAT_KINDS.map((kind) => chat(kind, { kind }));
  const kept = Object.fromEntries(CHAT_KINDS.map((kind) => [kind, 'turned off']));
  expect(switched(chatCleanup(), ...every())).toEqual(kept);
  expect(switched(chatCleanup({}, { copies: true, files: EVERY_CHAT_CLEANUP.files }), ...every())).toEqual(kept);
  for (const kind of CHAT_KINDS)
    for (const action of ['archive', 'delete'] as const) {
      const rules = chatCleanup({ [kind]: { action, days: 10 } });
      expect(switched(rules, ...every())).toEqual({ ...kept, [kind]: action });
      const one = (quietSince: number) => switched(rules, chat('a', { kind, quietSince }))['a'];
      expect(one(ago(11))).toBe(action);
      expect(one(ago(9))).toBe('recent');
    }
});

test('a chat already archived is deleted once its days are up, and left alone where its kind is archived', () => {
  for (const kind of CHAT_KINDS) {
    const old = chat('a', { kind, archived: true });
    expect(switched(all({ action: 'delete', days: 39 }), old)['a']).toBe('delete');
    expect(switched(all({ action: 'delete', days: 41 }), old)['a']).toBe('recent');
    expect(switched(all({ action: 'archive', days: 1 }), old)['a']).toBe('already archived');
  }
});

test("a person's chat is deleted only when their own chats are set to delete", () => {
  const mine = chat('mine', { kind: 'own', quietSince: ago(4000) });
  for (const kind of CHAT_KINDS.filter((k) => k !== 'own'))
    expect(switched(chatCleanup({ [kind]: { action: 'delete', days: 1 } }), mine)['mine']).toBe('turned off');
  expect(switched(chatCleanup({ own: { action: 'delete', days: 1 } }), mine)['mine']).toBe('delete');
});

test('a pinned chat stays', () => {
  expect(alone({ pinned: true })).toBe('pinned');
  expect(alone({ kind: 'own', pinned: true })).toBe('pinned');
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
    for (const kind of CHAT_KINDS)
      for (const action of ['archive', 'delete'] as const) {
        const rules = all({ action, days: 1 });
        expect(switched(rules, chat('a', { kind, hold: why, quietSince: ago(400) }))['a']).toBe(why);
      }
});

test('a chat whose last activity is unknown stays', () => {
  expect(alone({ quietSince: 0 })).toBe('last activity unknown');
});

test('a helper stays while any chat above it is not over, archived or deleted', () => {
  const chats = [
    chat('top', { kind: 'own', quietSince: ago(1), hold: 'running' }),
    helper('mid', 'top'),
    helper('low', 'mid'),
  ];
  for (const action of ['archive', 'delete'] as const)
    expect(switched(all({ action, days: 7 }), ...chats)).toEqual({
      top: 'running',
      mid: 'its parent: running',
      low: 'its parent: running',
    });
  // a parent that is only recent, or pinned, does not keep its helpers
  expect(found(chat('top', { pinned: true }), helper('mid', 'top'))['mid']).toBe('delete');
});

test('no chat is deleted while a chat under it stays or is only archived', () => {
  expect(found(chat('lead'), helper('h', 'lead', { quietSince: ago(2) }))).toEqual({
    lead: 'a chat under it stays',
    h: 'recent',
  });
  // a person's fork is only archived, so what it was forked from stays
  expect(found(chat('lead'), chat('fork', { kind: 'own', parents: ['lead'] }))).toEqual({
    lead: 'a chat under it stays',
    fork: 'archive',
  });
  expect(found(chat('lead'), helper('h', 'lead'))).toEqual({ lead: 'delete', h: 'delete' });

  const mixed = (helpers: ChatRule['action']) =>
    chatCleanup({ runs: { action: 'delete', days: 30 }, helpers: { action: helpers, days: 7 } });
  expect(switched(mixed('archive'), chat('lead'), helper('h', 'lead'))).toEqual({
    lead: 'a chat under it stays',
    h: 'archive',
  });
  expect(switched(mixed('keep'), chat('lead'), helper('h', 'lead'))).toEqual({
    lead: 'a chat under it stays',
    h: 'turned off',
  });
  // and further down
  const deep = [chat('lead'), helper('h', 'lead'), chat('own', { kind: 'own', parents: ['h'] })];
  expect(switched(mixed('delete'), ...deep)).toEqual({
    lead: 'a chat under it stays',
    h: 'a chat under it stays',
    own: 'turned off',
  });
});

test("a person's chat set to delete goes only with everything under it", () => {
  const rules = (helpers: ChatRule['action']) =>
    chatCleanup({ own: { action: 'delete', days: 30 }, helpers: { action: helpers, days: 7 } });
  const chats = [chat('mine', { kind: 'own' }), helper('h', 'mine')];
  expect(switched(rules('delete'), ...chats)).toEqual({ mine: 'delete', h: 'delete' });
  expect(switched(rules('keep'), ...chats)).toEqual({ mine: 'a chat under it stays', h: 'turned off' });
});

test('a chat is archived over chats that stay, but not over a side chat that must or a helper still running', () => {
  const lead = chat('lead', { kind: 'own' });
  const side = { kind: 'own', parents: ['lead'], sideChat: true } as const;
  expect(found(lead, chat('s', { ...side, pinned: true }))['lead']).toBe('a chat under it stays');
  expect(found(lead, chat('s', { ...side, archived: true }))['lead']).toBe('archive');
  expect(found(lead, chat('s', side))['lead']).toBe('archive');
  const archives = chatCleanup({ own: { action: 'archive', days: 30 } });
  expect(switched(archives, lead, chat('s', { ...side, kind: 'runs' }))['lead']).toBe('a chat under it stays');
  expect(switched(archives, lead, helper('h', 'lead'))['lead']).toBe('archive');
  expect(switched(archives, lead, helper('h', 'lead', { hold: 'running' }))['lead']).toBe('a chat under it stays');
});

test('a loop in the lineage keeps its chats', () => {
  const got = found(chat('a', { parents: ['b'] }), chat('b', { parents: ['a'] }));
  expect(Object.values(got)).toContain('a chat under it stays');
});

test('chats under others are acted on first', () => {
  const chats = [chat('lead'), helper('h', 'lead'), helper('deep', 'h'), chat('kept', { pinned: true })];
  expect(inOrder(chats, verdicts(chats, NOW, EVERY_CHAT_CLEANUP)).map((t) => t.chat.id)).toEqual(['deep', 'h', 'lead']);
});
