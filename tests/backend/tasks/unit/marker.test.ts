// A final message that ends in a NO_REPLY / NO_ACTION line after a real answer loses that line.
import { expect, test } from 'bun:test';
import { withoutTrailingMarker } from '#backend/src/features/tasks/utils/marker.ts';

const REPLY = ['NO_REPLY'];
const BOTH = ['NO_REPLY', 'NO_ACTION'];

test('a final that is only the marker stays as it is', () => {
  expect(withoutTrailingMarker('NO_REPLY: nothing new', REPLY)).toBe('NO_REPLY: nothing new');
  expect(withoutTrailingMarker('`NO_REPLY`\n', REPLY)).toBe('`NO_REPLY`\n');
});

test('an answer then a marker line is the answer alone', () => {
  const answer = 'First paragraph.\n\nSecond paragraph.';
  expect(withoutTrailingMarker(`${answer}\n\nNO_REPLY: nothing to post, answer stays in T3`, REPLY)).toBe(answer);
  expect(withoutTrailingMarker(`${answer}\nNO_REPLY`, REPLY)).toBe(answer);
});

test('a backticked marker line goes too', () => {
  expect(withoutTrailingMarker('Done.\n\n`NO_REPLY: done`', REPLY)).toBe('Done.');
  expect(withoutTrailingMarker('Done.\n`NO_ACTION`', BOTH)).toBe('Done.');
});

test('trailing whitespace after the marker line does not keep it', () => {
  expect(withoutTrailingMarker('Done.\n\nNO_REPLY: ok  \n\n  ', REPLY)).toBe('Done.');
});

test('the marker word inside a sentence or before more text stays', () => {
  const inSentence = 'Use NO_REPLY when there is nothing to say.';
  expect(withoutTrailingMarker(inSentence, REPLY)).toBe(inSentence);
  const middle = 'Intro.\nNO_REPLY: x\nMore text after it.';
  expect(withoutTrailingMarker(middle, REPLY)).toBe(middle);
  expect(withoutTrailingMarker('Done.\nNO_REPLY_LATER is a name', REPLY)).toBe('Done.\nNO_REPLY_LATER is a name');
});

test('only the markers given are removed', () => {
  expect(withoutTrailingMarker('Done.\nNO_ACTION: x', REPLY)).toBe('Done.\nNO_ACTION: x');
});
