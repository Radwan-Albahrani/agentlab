// Vacation mode's rules, the same for the companion, the channels service and the hub: the settings it is kept in, the
// marker every message sent for the person starts with, which Slack messages are in its scope, and when it is on. No Zod,
// so the web app imports it.

export const VACATION_ON = 'vacation';
export const VACATION_UNTIL = 'vacation_until';
export const VACATION_NOTE = 'vacation_note';
export const VACATION_PLACES = 'vacation_places';
export const VACATION_KEYS: readonly string[] = [VACATION_ON, VACATION_UNTIL, VACATION_NOTE, VACATION_PLACES];

// The places it answers in: this one stands for direct messages and group messages, any other is a channel's id.
export const PLACE_DMS = 'dms';

// What to add when the owner's Slack user token is missing (the switch says it, so does the refusal).
export const VACATION_TOKEN_NOTE =
  'Add your Slack user token to the Slack channel (OAuth & Permissions → User OAuth Token), with the search:read scope' +
  ' (reinstall the app from its manifest to get it).';

// A task started by vacation mode says so in its audit's `via` (a stored column, so a restart keeps it).
export const VACATION_VIA = 'vacation mode';

// What the activity list and the companion's events call each step.
export const VACATION_EVENTS = {
  seen: 'vacation_seen', // a message in scope was noticed
  skipped: 'vacation_skipped', // ... and not answered (why in its detail)
  sent: 'vacation_sent', // a reply went out for the person
  waiting: 'vacation_waiting', // a draft waits for the person's OK
  failed: 'vacation_failed', // a reply could not go out
  digest: 'vacation_digest',
} as const;
export const VACATION_EVENT_KINDS: readonly string[] = Object.values(VACATION_EVENTS);

// At most one automatic reply per conversation in this long; the person's own OK on a draft is not counted.
export const VACATION_REPLY_GAP_MS = 30 * 60_000;
// A message that waits this long without a verdict from its turn is listed as unanswered.
export const VACATION_TURN_TIMEOUT_MS = 30 * 60_000;
// The longest reply that goes without the person's OK.
export const VACATION_AUTO_MAX_CHARS = 1500;

// The marker every reply sent for the person starts with. It is posted by the companion (its name is the poster's), the
// person's first name comes from data; the emoji is the one fixed part.
export const VACATION_MARKER = '🌿';

export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? '';
}

// The line every reply starts with: on whose behalf it is written.
export function markerLine(person: string): string {
  return `${VACATION_MARKER} On ${firstName(person) || person}'s behalf while they're away:`;
}

// The text as it is posted: the marker, then what the companion wrote.
export function marked(person: string, text: string): string {
  return `${markerLine(person)}\n${text.trim()}`;
}

export function hasMarker(text: string): boolean {
  return text.startsWith(`${VACATION_MARKER} `);
}

export interface Vacation {
  on: boolean;
  until: number | null; // epoch ms the mode ends at; null: until turned off
  note: string;
  places: string[]; // PLACE_DMS and channel ids it answers in
}

// A saved end ("2026-12-20T23:59:59+03:00" or epoch ms as text) as epoch ms; null when none or unreadable.
export function untilOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = value.trim();
  const at = /^\d{10,}$/.test(text) ? Number(text) : Date.parse(text);
  return Number.isFinite(at) ? at : null;
}

export function vacationOf(on: unknown, until: unknown, note: unknown, places: unknown = [PLACE_DMS]): Vacation {
  return {
    on: on === true,
    until: untilOf(until),
    note: typeof note === 'string' ? note.trim() : '',
    places: Array.isArray(places) ? places.filter((p): p is string => typeof p === 'string' && p !== '') : [],
  };
}

// Whether the mode is in force at `now`: switched on, and not past its end.
export function vacationActive(v: Vacation, now: number): boolean {
  return v.on && (v.until === null || now < v.until);
}

// What Slack's message event is, for vacation mode: the kind it is in scope as, or null when it is out of scope.
// dm: a direct message to the person; group: a group DM that has them in it; mention: a channel message that names them;
// thread: a reply in a channel thread the person started or wrote in, that is addressed to them (it names nobody else).
// Never: bots, the person themselves, edits and other service messages, and a channel message that only hit @channel,
// @here or @everyone (it holds no mention of the person).
export type Scope = 'dm' | 'group' | 'mention' | 'thread';

export interface Seen {
  channelType: string;
  user: string;
  owner: string;
  text: string;
  bot: boolean;
  subtype: string;
  inThread: boolean; // a reply in a thread the person is part of (started, or wrote in)
}

const PLAIN_SUBTYPES = new Set(['', 'thread_broadcast', 'file_share']);
const NAMES_SOMEONE = /<@[UW][A-Z0-9_]+>/;

export function scopeOf(m: Seen): Scope | null {
  if (m.bot || !m.user || !m.owner || m.user === m.owner || !PLAIN_SUBTYPES.has(m.subtype)) return null;
  if (m.channelType === 'im') return 'dm';
  if (m.channelType === 'mpim') return 'group';
  if (m.channelType !== 'channel' && m.channelType !== 'group') return null;
  if (m.text.includes(`<@${m.owner}>`)) return 'mention';
  // a reply that names somebody else is for them, not for the person
  return m.inThread && !NAMES_SOMEONE.test(m.text) ? 'thread' : null;
}

// Whether the person's chosen places include where this message came from: direct and group messages are one choice, a
// channel's messages need that channel picked.
export function inPlaces(v: Vacation, scope: Scope, channel: string): boolean {
  return scope === 'mention' || scope === 'thread' ? v.places.includes(channel) : v.places.includes(PLACE_DMS);
}

// What each scope is called in a line of the activity list.
export const SCOPE_WORDS: Record<Scope, string> = {
  dm: 'a direct message',
  group: 'a group message',
  mention: 'a mention',
  thread: 'a reply in their thread',
};
