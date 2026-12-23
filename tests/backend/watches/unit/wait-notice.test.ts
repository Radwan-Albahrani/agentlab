// What a watch's notices list: its claims by their short names, grouped by how each stands, short enough for a chat.
import { expect, test } from 'bun:test';
import { chatSummary, extendTold, type Summary } from '#backend/src/features/watches/utils/prompts.ts';

const claim = (id: string, text = id) => ({ id, text });

test('a watch that goes on for one claim names it in the sentence', () => {
  expect(extendTold([], [], [claim('timeouts', 'stops the timeouts')])).toEqual({
    why: 'waiting for traffic on "stops the timeouts"',
    list: '',
  });
});

test('for several it counts them, with their short names by what each waits for', () => {
  const { why, list } = extendTold(
    [claim('speed')],
    [{ number: 7, state: 'merged' }],
    [claim('report-pages'), claim('report-files')],
  );
  expect(why).toBe(
    'still unsure about 1 claim; waiting for traffic on 2 claims; waiting for a release that includes #7',
  );
  expect(list).toBe('\n- **Still unsure:** speed\n- **Not used yet:** report pages, report files');
});

test('a claim’s name brings no link or markup into the chat', () => {
  const { list } = extendTold([], [], [claim('see https://example.com/x'), claim('**b** <@U1>')]);
  expect(list).toBe('\n- **Not used yet:** see example·com/x, b U1');
});

const summary = (verdict: Summary['verdict'], claims: [string, Summary['claims'][number]['state'], 'owner'?][]) =>
  chatSummary({
    number: 7,
    hours: 4,
    verdict,
    claims: claims.map(([id, state, aside]) => ({
      ...claim(id),
      state,
      detail: 'from a log',
      aside: aside ?? (state === 'set_aside' ? 'unconfirmable' : ''),
    })),
    broke: [],
  });

test('the end says how many claims were verified, then names them by how each ended', () => {
  expect(
    summary('partly', [
      ['report-pages', 'confirmed'],
      ['report-files', 'not_confirmed'],
      ['org-logo', 'set_aside'],
      ['old-links', 'set_aside', 'owner'],
    ]),
  ).toBe(
    '#7: 1 of 4 verified.\n- **Verified:** report pages\n- **Couldn’t confirm:** report files\n- **Can’t be checked:** org logo\n- **Skipped:** old links\n- Nothing new broke in 4 h',
  );
});

test('nothing confirmed says so, and what doesn’t work comes first', () => {
  expect(summary('unverified', [['org-logo', 'set_aside']])).toStartWith('#7: Nothing verified.\n');
  expect(
    summary('failed', [
      ['a', 'confirmed'],
      ['b', 'failing'],
    ]),
  ).toStartWith('#7: Didn’t work.\n- **Not working:** b\n- **Verified:** a\n');
});
