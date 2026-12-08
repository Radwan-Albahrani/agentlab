// Times for people: one module, named forms, a 12-hour clock with AM/PM everywhere.
import { fresh } from '../../support/harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as prompts from '#companion/src/prompts.ts';
import * as when from '@agentlab/platform/chat/when';

const SRC = join(Bun.resolveSync('#companion/src/main.ts', import.meta.dir), '..');

beforeEach(fresh);

function at(y: number, mo: number, d: number, h: number, mi: number): number {
  return new Date(y, mo - 1, d, h, mi).getTime() / 1000;
}

test.each([
  ['time', '9:05 AM'],
  ['day', 'Thu 9:05 AM'],
  ['date', 'Thu Oct 29, 9:05 AM'],
  ['stamp', 'Oct 29, 9:05 AM'],
] as const)('each form is twelve hour with no leading zeros: %s', (form, shown) => {
  expect(when.say(at(2026, 10, 29, 9, 5), form)).toBe(shown);
});

test('noon and midnight read as twelve', () => {
  expect(when.say(at(2026, 10, 29, 12, 0))).toBe('12:00 PM');
  expect(when.say(at(2026, 10, 29, 0, 30))).toBe('12:30 AM');
  expect(when.say(at(2026, 11, 7, 16, 45), 'stamp')).toBe('Nov 7, 4:45 PM');
});

test('near names the day only when it is more than a day away', () => {
  const soon = Date.now() / 1000 + 3600;
  expect(when.say(soon, 'near')).toBe(when.say(soon, 'time'));
  const later = Date.now() / 1000 + 3 * 86400;
  expect(when.say(later, 'near')).toBe(when.say(later, 'day'));
});

// Only ISO stamps (for T3 and the agent to compute with) and the log may read the hour; anything else goes via when.
test('no time for people is written on a 24 hour clock', () => {
  const offenders: string[] = [];
  const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  for (const name of files.sort()) {
    if (name === 'when.ts') continue;
    readFileSync(join(SRC, name), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        const iso = line.includes('T${pad(at.getHours())}'); // an ISO stamp
        if (
          (/getHours\(\)|hour12|hourCycle|toLocaleTimeString|toTimeString/.test(line) && !iso) ||
          line.includes('HH:mm')
        ) {
          offenders.push(`${name}:${i + 1}: ${line.trim()}`);
        }
      });
  }
  expect(offenders).toEqual([]);
});

test('the agent is told to write times with am and pm', () => {
  const base = {
    ask: 'x',
    owner: 'Sam',
    where: 'a DM with you',
    lines: [],
    files: [],
    folder: 'f',
    channel: '',
    channels: [],
    openPolls: '',
  };
  const p = prompts.task(base);
  expect(p).toContain(when.RULE);
  expect(prompts.sideAnswer('status?', 'record')).toContain(when.RULE);
  expect(prompts.task({ ...base, guest: 'Alex' })).toContain(when.RULE);
  expect(prompts.errand('Ali', 'asked you', 'Sam', 'x', [], [], 'f')).toContain(when.RULE);
});
