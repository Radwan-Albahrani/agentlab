import { expect, test } from 'vitest';
import { CARD } from './Approvals';

test('an approval card is answered once: never done without being handed to the companion first', () => {
  expect(CARD.to('ready', 'sending')).toBe('sending');
  expect(CARD.to('sending', 'handed')).toBe('handed');
  expect(CARD.to('handed', 'done')).toBe('done');
  expect(CARD.can('ready', 'done')).toBe(false);
  expect(CARD.can('done', 'sending')).toBe(false); // a decided card has no buttons
  expect(CARD.to('failed', 'sending')).toBe('sending'); // a failed one can be tried again
});

test('a yes is held in the hub first: undone, the card is ready again; not undone, it is handed on', () => {
  expect(CARD.to('sending', 'held')).toBe('held');
  expect(CARD.to('held', 'ready')).toBe('ready');
  expect(CARD.to('held', 'handed')).toBe('handed');
  expect(CARD.can('held', 'done')).toBe(false); // never done while the hub still holds it
});
