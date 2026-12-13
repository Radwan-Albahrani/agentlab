import { expect, test } from 'bun:test';
import {
  TRIAGE_UNKNOWN,
  VACATION_AUTO_MAX_CHARS,
  awayText,
  holdingText,
  inPlaces,
  parseTriage,
  parseVerdict,
  scopeOf,
  textProblems,
  vacationOf,
} from '#packages/core/src/vacation-rules.ts';

test('the advisors verdict is read from the JSON in its words', () => {
  expect(parseVerdict('{"verdict": "approve", "why": "plain"}')).toEqual({
    verdict: 'approve',
    text: '',
    why: 'plain',
  });
  expect(parseVerdict('Sure thing:\n```json\n{"verdict":"escalate","why":"needs a decision"}\n```')).toEqual({
    verdict: 'escalate',
    text: '',
    why: 'needs a decision',
  });
  expect(parseVerdict('{"verdict":"revise","text":"  Better. ","why":"x"}')).toEqual({
    verdict: 'revise',
    text: 'Better.',
    why: 'x',
  });
});

test('no usable verdict: words only, broken JSON, an unknown verdict, a revision with no text', () => {
  expect(parseVerdict('Looks fine to me')).toBeNull();
  expect(parseVerdict('{"verdict": "approve"')).toBeNull();
  expect(parseVerdict('{"verdict": "send it"}')).toBeNull();
  expect(parseVerdict('{"verdict": "revise", "text": "  "}')).toBeNull();
  expect(parseVerdict('[1]')).toBeNull();
});

test('an approval or an escalation carries no replacement text', () => {
  expect(parseVerdict('{"verdict":"approve","text":"sneaky"}')?.text).toBe('');
});

test('the holding reply says the person is away and that it was passed to them', () => {
  expect(holdingText('Sam Rivers', 'Dec 20')).toBe(
    "Sam is away until Dec 20. I've passed this to them and they'll get back to you.",
  );
  expect(holdingText('Sam Rivers', '')).toBe("Sam is away. I've passed this to them and they'll get back to you.");
});

test('the code refuses a long reply and a pointer to another conversation, whatever the advisor said', () => {
  expect(textProblems('Back Monday.')).toEqual([]);
  expect(textProblems('x'.repeat(VACATION_AUTO_MAX_CHARS + 1))).toEqual(['it is long']);
  expect(textProblems('see <#C0123ABC|secret>')).toEqual(['it points at another conversation']);
  expect(textProblems('https://acme.slack.com/archives/C1/p1')).toEqual(['it points at another conversation']);
});

test('a message to the companion itself is in scope in every kind of chat, and in every place', () => {
  const base = { user: 'U_SAM', owner: 'U_OWNER', text: 'hi', bot: false, subtype: '', inThread: false, toBot: true };
  for (const channelType of ['im', 'mpim', 'channel', 'group']) expect(scopeOf({ ...base, channelType })).toBe('bot');
  expect(scopeOf({ ...base, channelType: 'app_home' })).toBeNull();
  // never a bot, the person, or an edit
  expect(scopeOf({ ...base, channelType: 'im', bot: true })).toBeNull();
  expect(scopeOf({ ...base, channelType: 'im', user: 'U_OWNER' })).toBeNull();
  expect(scopeOf({ ...base, channelType: 'im', subtype: 'message_changed' })).toBeNull();
  const none = vacationOf(true, null, '', []);
  expect(inPlaces(none, 'bot', 'C_ANY')).toBe(true);
  expect(inPlaces(none, 'mention', 'C_ANY')).toBe(false);
});

test('the first look: trivial or not, and anything unclear is the full process', () => {
  expect(parseTriage('{"trivial": true, "why": "a greeting"}')).toEqual({ trivial: true, why: 'a greeting' });
  expect(parseTriage('Sure:\n{"trivial": false}')).toEqual({ trivial: false, why: '' });
  expect(parseTriage('{"trivial": "yes"}')).toBeNull();
  expect(parseTriage('probably trivial')).toBeNull();
  expect(TRIAGE_UNKNOWN.trivial).toBe(false);
});

test('the reply to a trivial message is a template: the person is away, then their own note', () => {
  expect(awayText('Sam Rivers', 'Dec 20', 'Urgent things go to Jo.')).toBe(
    'Sam is away until Dec 20 and will see this when back. Urgent things go to Jo.',
  );
  expect(awayText('Sam Rivers', '', '')).toBe('Sam is away and will see this when back.');
});
