// A command is explicit: "/" or "$" right before letters, at the start of the message.
import { expect, test } from 'bun:test';
import { commandWord } from '#backend/src/features/channels/index.ts';

test.each([
  ['/assign shop', 'assign', 'shop'],
  ['$assign shop', 'assign', 'shop'],
  ['  /Assign   My Shop  ', 'assign', 'My Shop'],
  ['/assign', 'assign', ''],
  ['/status\nnow', 'status', 'now'],
])('%p is a command', (text, name, rest) => {
  expect(commandWord(text)).toEqual({ name, rest });
});

test.each(['assign shop', 'please /assign shop', '$5 for lunch', '/workspace/x is gone', '/ assign shop', '/a2 x', ''])(
  '%p is an ordinary message',
  (text) => {
    expect(commandWord(text)).toBeNull();
  },
);
