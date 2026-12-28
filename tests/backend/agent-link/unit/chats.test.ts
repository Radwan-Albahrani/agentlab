// What the agent answers about the chats cards are on.
import { describe, expect, test } from 'bun:test';
import { PR_OPEN } from '@agentlab/core/runtime';
import type { T3Chat } from '@agentlab/t3';
import { saidOf } from '#backend/src/features/agent-link/utils/chats.ts';

const chat = (id: string, over: Partial<T3Chat> = {}): T3Chat => ({
  id,
  check: false,
  parents: [],
  helper: false,
  sideChat: false,
  quietSince: 10,
  pinned: false,
  archived: false,
  hold: '',
  ...over,
});

describe('what T3 says of a card’s chat', () => {
  test('a chat T3 does not list is deleted, an archived one says so', () => {
    expect(saidOf(['gone', 'old'], [chat('old', { archived: true })])).toEqual([
      { thread: 'gone', state: 'deleted', quietSince: 0, busy: false },
      { thread: 'old', state: 'archived', quietSince: 10, busy: false },
    ]);
  });

  test('a chat is as lately active as the chats it started', () => {
    const [said] = saidOf(['a'], [chat('a'), chat('b', { parents: ['a'], quietSince: 50 })]);
    expect(said?.quietSince).toBe(50);
  });

  test('a question or a scheduled task keeps it alive; an open pull request does not', () => {
    const busy = (hold: string) => saidOf(['a'], [chat('a', { hold })])[0]?.busy;
    expect(['waiting on you', 'scheduled task', PR_OPEN, ''].map(busy)).toEqual([true, true, false, false]);
  });
});
