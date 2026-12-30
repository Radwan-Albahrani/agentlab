// Events as a calendar file and as words.
import { expect, test } from 'bun:test';
import { eventWords, icsFile } from '#packages/platform/src/chat/events.ts';

const EVENT = {
  name: 'Games; cards, and \\ more',
  start: Date.parse('2027-01-02T16:00:00+01:00'),
  end: Date.parse('2027-01-02T18:30:00+01:00'),
  place: { name: 'The hall', address: '1 Example Street', lat: 52.5, lng: 13.4 },
  about: `Bring snacks.\nSee you! ${'é'.repeat(80)}`,
  reminder: 30,
};

test('the calendar file has UTC times, escaped text and lines folded at 75 bytes', () => {
  const file = icsFile(EVENT, 'u1', 0);
  const lines = file.split('\r\n');
  expect(Math.max(...lines.map((l) => Buffer.byteLength(l)))).toBeLessThanOrEqual(75);
  const unfolded = file.replaceAll('\r\n ', '').split('\r\n');
  expect(unfolded).toContain('DTSTART:20270102T150000Z');
  expect(unfolded).toContain('DTEND:20270102T173000Z');
  expect(unfolded).toContain('SUMMARY:Games\\; cards\\, and \\\\ more');
  expect(unfolded).toContain(`DESCRIPTION:Bring snacks.\\nSee you! ${'é'.repeat(80)}`);
  expect(unfolded).toContain('TRIGGER:-PT30M');
  expect(unfolded).not.toContain('STATUS:CANCELLED');
  expect(icsFile({ ...EVENT, cancelled: true }, 'u1', 0)).toContain('STATUS:CANCELLED');
});

test('the words say cancelled, where, and who is missing from them', () => {
  const who = { going: ['Alex'], maybe: [], cantGo: [], complete: false };
  const words = eventWords({ ...EVENT, cancelled: true }, who);
  expect(words).toContain('📅 Cancelled event:');
  expect(words).toContain('Where: The hall, 1 Example Street (https://maps.google.com/?q=52.5,13.4)');
  expect(words).toContain('Going (1): Alex');
  expect(words).toContain('Maybe (0): no one');
  expect(words).toContain('Some answers may be missing');
});
