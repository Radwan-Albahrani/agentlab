import { expect, test } from 'vitest';
import type { Decision, NeedItem } from '../api/types';
import { inbox, worthALook } from './inbox';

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

test('an item stands for its decisions, and only uncounted items without one are worth a look', () => {
  const shownEarly = need('scout: 1 more', { count: 0, decisions: [decision('post', 5, 'Sara')] });
  expect(inbox([shownEarly]).map((r) => r.d?.id)).toEqual(['post']);
  expect(worthALook([shownEarly, need('not set up', { count: 0 })]).map((n) => n.title)).toEqual(['not set up']);
});
