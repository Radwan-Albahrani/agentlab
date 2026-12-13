import { describe, expect, test } from 'bun:test';
import {
  PLACE_DMS,
  VACATION_MARKER,
  firstName,
  hasMarker,
  inPlaces,
  markerLine,
  marked,
  scopeOf,
  untilOf,
  vacationActive,
  vacationOf,
  type Seen,
} from '#packages/core/src/vacation-rules.ts';

const OWNER = 'U_OWNER';
const seen = (over: Partial<Seen>): Seen => ({
  channelType: 'im',
  user: 'U_SAM',
  owner: OWNER,
  text: 'hello',
  bot: false,
  subtype: '',
  inThread: false,
  ...over,
});

describe('which messages are in scope', () => {
  test('a direct message, a group message and a channel mention are', () => {
    expect(scopeOf(seen({}))).toBe('dm');
    expect(scopeOf(seen({ channelType: 'mpim' }))).toBe('group');
    expect(scopeOf(seen({ channelType: 'channel', text: `<@${OWNER}> can you look?` }))).toBe('mention');
    expect(scopeOf(seen({ channelType: 'group', text: `ping <@${OWNER}>` }))).toBe('mention');
  });

  test('a thread reply that names nobody else, in a thread the person is in, is', () => {
    expect(scopeOf(seen({ channelType: 'channel', text: 'and the second one?', inThread: true }))).toBe('thread');
  });

  test('a thread reply that names somebody else, or in a thread the person is not in, is not', () => {
    expect(scopeOf(seen({ channelType: 'channel', text: '<@U_JO> and the second one?', inThread: true }))).toBeNull();
    expect(scopeOf(seen({ channelType: 'channel', text: 'and the second one?', inThread: false }))).toBeNull();
  });

  test('a plain channel message, and one that only hit @channel or @here, is not', () => {
    expect(scopeOf(seen({ channelType: 'channel', text: 'lunch?' }))).toBeNull();
    expect(scopeOf(seen({ channelType: 'channel', text: '<!channel> deploy at five' }))).toBeNull();
    expect(scopeOf(seen({ channelType: 'channel', text: '<!here> standup' }))).toBeNull();
    expect(scopeOf(seen({ channelType: 'channel', text: '<!everyone> hi', inThread: true }))).toBe('thread');
  });

  test('a bot, the person themselves and edits or service messages are not', () => {
    expect(scopeOf(seen({ bot: true }))).toBeNull();
    expect(scopeOf(seen({ user: OWNER }))).toBeNull();
    expect(scopeOf(seen({ user: '' }))).toBeNull();
    expect(scopeOf(seen({ subtype: 'message_changed' }))).toBeNull();
    expect(scopeOf(seen({ subtype: 'channel_join' }))).toBeNull();
    expect(scopeOf(seen({ subtype: 'file_share' }))).toBe('dm');
  });

  test('a conversation kind it does not know is not', () => {
    expect(scopeOf(seen({ channelType: 'app_home' }))).toBeNull();
  });
});

describe('the places the person chose', () => {
  const v = vacationOf(true, null, '', [PLACE_DMS, 'C_PICKED']);

  test('direct and group messages are one choice', () => {
    expect(inPlaces(v, 'dm', 'D1')).toBe(true);
    expect(inPlaces(v, 'group', 'G1')).toBe(true);
    expect(inPlaces(vacationOf(true, null, '', ['C_PICKED']), 'dm', 'D1')).toBe(false);
  });

  test('a channel answers only when picked', () => {
    expect(inPlaces(v, 'mention', 'C_PICKED')).toBe(true);
    expect(inPlaces(v, 'thread', 'C_PICKED')).toBe(true);
    expect(inPlaces(v, 'mention', 'C_OTHER')).toBe(false);
    expect(inPlaces(vacationOf(true, null, '', [PLACE_DMS]), 'mention', 'C_PICKED')).toBe(false);
  });
});

describe('the marker', () => {
  test('every reply starts with whose behalf it is written on, by first name', () => {
    expect(markerLine('Radwan Albahrani')).toBe(`${VACATION_MARKER} On Radwan's behalf while they're away:`);
    expect(firstName('  Sam   Lee ')).toBe('Sam');
    const text = marked('Sam Lee', '  Back Monday.  ');
    expect(text).toBe(`${VACATION_MARKER} On Sam's behalf while they're away:\nBack Monday.`);
    expect(hasMarker(text)).toBe(true);
    expect(hasMarker('Back Monday.')).toBe(false);
  });
});

describe('when it is on', () => {
  test('off by default, and a switch that is not exactly true is off', () => {
    expect(vacationOf(undefined, null, '').on).toBe(false);
    expect(vacationOf('true', null, '').on).toBe(false);
    expect(vacationActive(vacationOf(false, null, ''), 1)).toBe(false);
  });

  test('on with no end until it is turned off, with one until that moment', () => {
    expect(vacationActive(vacationOf(true, null, ''), 1_800_000_000_000)).toBe(true);
    const v = vacationOf(true, '2026-12-20T23:59:59Z', '');
    expect(vacationActive(v, Date.parse('2026-12-20T23:00:00Z'))).toBe(true);
    expect(vacationActive(v, Date.parse('2026-12-21T00:00:00Z'))).toBe(false);
  });

  test('an end date reads from an ISO time, epoch text or a number; anything else is no end', () => {
    expect(untilOf('2026-12-20T23:59:59Z')).toBe(Date.parse('2026-12-20T23:59:59Z'));
    expect(untilOf('1800000000000')).toBe(1_800_000_000_000);
    expect(untilOf(1_800_000_000_000)).toBe(1_800_000_000_000);
    expect(untilOf('')).toBeNull();
    expect(untilOf('soon')).toBeNull();
    expect(untilOf(null)).toBeNull();
  });

  test('the note is trimmed and the places keep only text', () => {
    const v = vacationOf(true, null, '  Back Monday ', [PLACE_DMS, 3, '', 'C1']);
    expect(v.note).toBe('Back Monday');
    expect(v.places).toEqual([PLACE_DMS, 'C1']);
  });
});
