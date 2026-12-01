import { expect, test } from 'vitest';
import { CARD } from '../screens/companion/Approvals';
import { IllegalStateError, Machine } from './machine';

test('a machine moves only along its moves', () => {
  const m = new Machine<'a' | 'b' | 'c'>('test', { a: ['b'], b: ['c'], c: [] });
  expect(m.to('a', 'b')).toBe('b');
  expect(m.can('a', 'c')).toBe(false);
  expect(() => m.to('a', 'c')).toThrow(IllegalStateError);
});

test('an approval card is answered once: never done without being handed to the companion first', () => {
  expect(CARD.to('ready', 'sending')).toBe('sending');
  expect(CARD.to('sending', 'handed')).toBe('handed');
  expect(CARD.to('handed', 'done')).toBe('done');
  expect(CARD.can('ready', 'done')).toBe(false);
  expect(CARD.can('done', 'sending')).toBe(false); // a decided card has no buttons
  expect(CARD.to('failed', 'sending')).toBe('sending'); // a failed one can be tried again
});
