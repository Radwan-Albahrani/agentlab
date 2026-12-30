// Events as words (what the agent and people read) and as an .ics file (for apps with no event message of their own).
import type { EventSpec } from '@agentlab/core/channels';
import { say } from './when.ts';

export interface Attendance {
  creator?: string;
  going: readonly string[];
  maybe: readonly string[];
  cantGo: readonly string[];
  waiting?: readonly string[]; // group members who have not answered, when they are known
  complete: boolean; // false: answers from before may be missing
}

const when = (ms: number): string => {
  const year = new Date(ms).getFullYear();
  return `${say(ms, 'date')}${year === new Date().getFullYear() ? '' : ` ${year}`}`;
};

const until = (start: number, end: number): string =>
  new Date(start).toDateString() === new Date(end).toDateString() ? say(end) : when(end);

export function eventWords(e: EventSpec, who?: Attendance): string {
  const place = e.place
    ? [e.place.name, e.place.address].filter(Boolean).join(', ') +
      (e.place.lat !== undefined && e.place.lng !== undefined
        ? ` (https://maps.google.com/?q=${e.place.lat},${e.place.lng})`
        : '')
    : '';
  const lines = [
    `📅 ${e.cancelled ? 'Cancelled event' : 'Event'}: ${e.name}`,
    `When: ${when(e.start)}${e.end ? ` to ${until(e.start, e.end)}` : ''}`,
    ...(place ? [`Where: ${place}`] : []),
    ...(e.about ? [`Details: ${e.about}`] : []),
  ];
  if (!who) return lines.join('\n');
  if (who.creator) lines.push(`Made by: ${who.creator}`);
  const list = (label: string, names: readonly string[]): string =>
    `${label} (${names.length}): ${names.join(', ') || 'no one'}`;
  lines.push(list('Going', who.going), list('Maybe', who.maybe), list("Can't go", who.cantGo));
  if (who.waiting) lines.push(list('Not answered yet', who.waiting));
  if (!who.complete) lines.push('Some answers may be missing: not every one since it was made could be read.');
  return lines.join('\n');
}

const escaped = (s: string): string =>
  s
    .replaceAll('\\', '\\\\')
    .replaceAll(';', '\\;')
    .replaceAll(',', '\\,')
    .replaceAll(/\r\n|\r|\n/g, '\\n');

// A content line folded at 75 bytes (RFC 5545), never inside a character.
function folded(line: string): string {
  let out = '';
  let used = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (used + size > 75) {
      out += '\r\n ';
      used = 1;
    }
    out += char;
    used += size;
  }
  return out;
}

const utc = (ms: number): string => new Date(ms).toISOString().replaceAll(/[-:]|\.\d{3}/g, '');

// The event as a calendar file; times are written in UTC, which every calendar shows in its own time zone.
export function icsFile(e: EventSpec, uid: string, now = Date.now()): string {
  const { place } = e;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//agentlab//companion//EN',
    'BEGIN:VEVENT',
    `UID:${uid}@agentlab`,
    `DTSTAMP:${utc(now)}`,
    `DTSTART:${utc(e.start)}`,
    ...(e.end ? [`DTEND:${utc(e.end)}`] : []),
    `SUMMARY:${escaped(e.name)}`,
    ...(place ? [`LOCATION:${escaped([place.name, place.address].filter(Boolean).join(', '))}`] : []),
    ...(place?.lat !== undefined && place.lng !== undefined ? [`GEO:${place.lat};${place.lng}`] : []),
    ...(e.about ? [`DESCRIPTION:${escaped(e.about)}`] : []),
    ...(e.cancelled ? ['STATUS:CANCELLED'] : []),
    ...(e.reminder === undefined
      ? []
      : [
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          `DESCRIPTION:${escaped(e.name)}`,
          `TRIGGER:-PT${e.reminder}M`,
          'END:VALARM',
        ]),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(folded).join('\r\n')}\r\n`;
}
