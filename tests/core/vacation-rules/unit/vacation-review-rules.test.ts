import { expect, test } from 'bun:test';
import { VACATION_AUTO_MAX_CHARS, holdingText, parseVerdict, textProblems } from '#packages/core/src/vacation-rules.ts';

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
