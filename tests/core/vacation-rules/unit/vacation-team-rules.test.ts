import { expect, test } from 'bun:test';
import {
  DEFAULT_SCHEDULE,
  NUDGE_URGENT,
  emptyLedger,
  localOf,
  nudgeFooter,
  nudgeRefusal,
  nudgeSent,
  nudgeText,
  scheduleOf,
  snoozeDays,
  trimLedger,
  working,
  type NudgeAsk,
  type Schedule,
} from '@agentlab/core/vacation-rules';

const MON_10 = Date.parse('2026-12-14T10:00:00Z'); // a Monday
const SAT_10 = Date.parse('2026-12-19T10:00:00Z');
const DAY = 86_400_000;
const UTC: Schedule = { ...DEFAULT_SCHEDULE, tz: 'UTC' };
const ask = (over: Partial<NudgeAsk> = {}): NudgeAsk => ({
  to: 'U_ALI',
  keys: ['pr:a/b#1:review'],
  matters: 'the release',
  urgent: '',
  ...over,
});
const refusal = (a: NudgeAsk, over: { at?: number; matters?: string; members?: string[] } = {}, l = emptyLedger()) =>
  nudgeRefusal(UTC, l, a, over.members ?? ['U_ALI'], over.matters ?? 'The release must not slip', over.at ?? MON_10);

test('the schedule reads its settings, and a bad one is the default', () => {
  expect(scheduleOf({})).toEqual(DEFAULT_SCHEDULE);
  expect(
    scheduleOf({ perDay: '2', from: '8', to: '17', tz: 'Europe/Berlin', weekends: true, repeatDays: '5' }),
  ).toEqual({
    perDay: 2,
    from: 8,
    to: 17,
    tz: 'Europe/Berlin',
    weekends: true,
    repeatDays: 5,
  });
  expect(scheduleOf({ perDay: 99, from: 20, to: 6, tz: 'Not/AZone', repeatDays: 0 })).toEqual(DEFAULT_SCHEDULE);
});

test('the local day, hour and weekday follow the timezone', () => {
  expect(localOf(MON_10, 'UTC')).toEqual({ day: '2026-12-14', hour: 10, weekday: 1 });
  expect(localOf(Date.parse('2026-12-14T23:30:00Z'), 'Asia/Tokyo')).toEqual({ day: '2026-12-15', hour: 8, weekday: 2 });
  expect(localOf(Date.parse('2026-12-14T00:00:00Z'), 'nope').hour).toBe(0);
});

test('working hours: inside the day only, weekends only when asked', () => {
  expect(working(UTC, MON_10)).toBe(true);
  expect(working(UTC, Date.parse('2026-12-14T08:59:00Z'))).toBe(false);
  expect(working(UTC, Date.parse('2026-12-14T18:00:00Z'))).toBe(false);
  expect(working(UTC, Date.parse('2026-12-14T17:59:00Z'))).toBe(true);
  expect(working(UTC, SAT_10)).toBe(false);
  expect(working({ ...UTC, weekends: true }, SAT_10)).toBe(true);
  // 10:00 in Berlin is 09:00 UTC; at 08:30 UTC the day has not started there, 07:30 in UTC terms is before too
  const berlin: Schedule = { ...UTC, tz: 'Europe/Berlin' };
  expect(working(berlin, Date.parse('2026-12-14T08:30:00Z'))).toBe(true);
  expect(working(berlin, Date.parse('2026-12-14T07:30:00Z'))).toBe(false);
});

test('a nudge that serves the instructions goes', () => {
  expect(refusal(ask())).toBe('');
});

test('without instructions only the urgent kinds go; with them, only what they cover', () => {
  expect(refusal(ask(), { matters: '' })).toContain('not said what matters');
  for (const urgent of NUDGE_URGENT) expect(refusal(ask({ urgent, matters: '' }), { matters: '' })).toBe('');
  expect(refusal(ask({ matters: '' }))).toContain('not about anything you said');
  expect(refusal(ask({ matters: '', urgent: 'ci_main' }))).toBe('');
  expect(refusal(ask({ urgent: 'whatever' }))).toBe('unknown urgency');
});

test('only the team, only something to say', () => {
  expect(refusal(ask({ to: 'U_OTHER' }))).toBe('that person is not on the team');
  expect(refusal(ask({ keys: [] }))).toContain('names nothing');
});

test('outside working hours and on a weekend nothing goes, urgent or not', () => {
  expect(refusal(ask(), { at: Date.parse('2026-12-14T20:00:00Z') })).toBe('outside their working hours');
  expect(refusal(ask(), { at: SAT_10 })).toBe('outside their working hours');
  expect(refusal(ask({ urgent: 'blocker' }), { at: SAT_10 })).toBe('outside their working hours');
});

test('one a day per person (the limit is the owners), counted in their local day', () => {
  const l = emptyLedger();
  nudgeSent(UTC, l, ask({ keys: ['a'] }), MON_10);
  expect(refusal(ask({ keys: ['b'] }), { at: MON_10 + 3_600_000 }, l)).toBe('already nudged today');
  // the next day it may
  expect(refusal(ask({ keys: ['b'] }), { at: MON_10 + DAY }, l)).toBe('');
  // another person is not counted
  expect(nudgeRefusal(UTC, l, ask({ to: 'U_BO', keys: ['b'] }), ['U_ALI', 'U_BO'], 'x', MON_10)).toBe('');
  // two a day when the owner allowed two
  const two = { ...UTC, perDay: 2 };
  expect(nudgeRefusal(two, l, ask({ keys: ['b'] }), ['U_ALI'], 'x', MON_10 + 3_600_000)).toBe('');
});

test('the same reminder is not sent again inside the days the owner set, and is after', () => {
  const l = emptyLedger();
  nudgeSent(UTC, l, ask(), MON_10);
  const tuesday = MON_10 + DAY;
  expect(refusal(ask(), { at: tuesday }, l)).toContain('was sent lately');
  expect(refusal(ask({ keys: ['pr:a/b#1:review', 'other'] }), { at: tuesday }, l)).toContain('pr:a/b#1:review');
  expect(refusal(ask({ keys: ['new'] }), { at: tuesday }, l)).toBe('');
  expect(refusal(ask(), { at: MON_10 + 4 * DAY }, l)).toBe(''); // Friday, past the 3 days
  // a different person with the same key is not held
  expect(nudgeRefusal(UTC, l, ask({ to: 'U_BO' }), ['U_BO'], 'x', tuesday)).toBe('');
});

test('a snooze holds everything for its days, urgent included', () => {
  const l = emptyLedger();
  l.snoozed['U_ALI'] = MON_10 + 3 * DAY;
  expect(refusal(ask(), {}, l)).toBe('they asked for quiet');
  expect(refusal(ask({ urgent: 'ci_main' }), {}, l)).toBe('they asked for quiet');
  expect(refusal(ask({ keys: ['new'] }), { at: MON_10 + 4 * DAY }, l)).toBe('');
});

test('the ledger forgets old reminders, days and snoozes', () => {
  const l = emptyLedger();
  nudgeSent(UTC, l, ask(), MON_10 - 40 * DAY);
  nudgeSent(UTC, l, ask({ keys: ['fresh'] }), MON_10);
  l.snoozed['U_ALI'] = MON_10 - DAY;
  trimLedger(l, MON_10);
  expect(Object.keys(l.sent)).toEqual(['U_ALI fresh']);
  expect(Object.keys(l.days['U_ALI'] ?? {})).toEqual(['2026-12-14']);
  expect(l.snoozed).toEqual({});
});

test('"snooze" and its forms ask for quiet; anything else does not', () => {
  expect(snoozeDays('snooze')).toBe(3);
  expect(snoozeDays('  Snooze. ')).toBe(3);
  expect(snoozeDays('please pause')).toBe(3);
  expect(snoozeDays('snooze for 5 days')).toBe(5);
  expect(snoozeDays('snooze 99')).toBe(3);
  expect(snoozeDays('stop')).toBe(3);
  expect(snoozeDays("I'll snooze the alarm and look at it tomorrow")).toBeNull();
  expect(snoozeDays('thanks, on it')).toBeNull();
});

test('a nudge is marked as written on the persons behalf and says how to stop', () => {
  const text = nudgeText('Sam Rivers', 'PR #1 waits for review.');
  expect(text.startsWith("🌿 On Sam's behalf while they're away:\n")).toBe(true);
  expect(text).toContain('PR #1 waits for review.');
  expect(text.endsWith(nudgeFooter())).toBe(true);
  expect(nudgeFooter()).toContain('snooze');
  expect(nudgeFooter()).toContain('3 days');
});
