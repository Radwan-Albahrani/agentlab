import { expect, test } from 'vitest';
import type { NeedItem } from '@agentlab/contracts/hub';
import type { Decision } from '@agentlab/contracts/hub-companions';
import { inbox, samePerson, worthALook } from './inbox';

const need = (title: string, over: Partial<NeedItem> = {}): NeedItem => ({
  tone: 'warn',
  icon: 'alert',
  title,
  detail: '',
  actions: [],
  count: 1,
  ...over,
});

const decision = (id: string, at: number, who = ''): Decision => ({
  id,
  kind: 'post',
  state: 'waiting',
  at,
  title: id,
  body: '',
  who,
  task: '',
  yes: 'Post it',
  no: "Don't post",
  result: '',
});

test('the inbox puts what keeps a colleague waiting first, then the oldest first', () => {
  const needs = [
    need('disk', { since: 50 }),
    need('scout: 2 requests', { count: 2, decisions: [decision('draft', 40), decision('omar', 300, 'Omar')] }),
    need('chat asking', { since: 10 }),
    need('sara task', { since: 200, who: 'Sara' }),
    need('not set up', { count: 0 }),
  ];
  const titles = inbox(needs).map((r) => r.d?.id ?? r.need.title);
  expect(titles).toEqual(['sara task', 'omar', 'chat asking', 'draft', 'disk']);
});

test('approve all takes what waits on the same person at the same companion, never a sign-in', () => {
  const omar = (id: string, over: Partial<Decision> = {}) => ({ ...decision(id, 1, 'Omar'), ...over });
  const scout = { name: 'scout', display: 'Scout', app: 'slack' as const };
  const rows = inbox([
    need('scout', {
      companion: scout,
      decisions: [omar('a'), omar('b'), omar('login', { kind: 'login' }), decision('sara', 2, 'Sara')],
    }),
    need('helper', { companion: { ...scout, name: 'helper' }, decisions: [omar('elsewhere')] }),
  ]);
  const first = rows.find((r) => r.d?.id === 'a');
  if (!first) throw new Error('no row');
  expect(samePerson(rows, first).map((r) => r.d?.id)).toEqual(['a', 'b']);
  const own = rows.find((r) => r.d?.id === 'sara');
  expect(own && samePerson(rows, { ...own, d: { ...own.d, who: '' } as Decision })).toEqual([]);
});

test('an item stands for its decisions, and only uncounted items without one are worth a look', () => {
  const shownEarly = need('scout: 1 more', { count: 0, decisions: [decision('post', 5, 'Sara')] });
  expect(inbox([shownEarly]).map((r) => r.d?.id)).toEqual(['post']);
  expect(worthALook([shownEarly, need('not set up', { count: 0 })]).map((n) => n.title)).toEqual(['not set up']);
});
