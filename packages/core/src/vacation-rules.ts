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
  holding: 'vacation_holding', // a matter only the person can answer: a holding reply went, and they were asked
  failed: 'vacation_failed', // a reply could not go out
  digest: 'vacation_digest',
} as const;
export const VACATION_EVENT_KINDS: readonly string[] = Object.values(VACATION_EVENTS);

// At most one automatic reply per conversation in this long.
export const VACATION_REPLY_GAP_MS = 30 * 60_000;
// The longest reply that goes out for the person.
export const VACATION_AUTO_MAX_CHARS = 1500;

// Every draft gets one quick check (the quick tier) before it goes. Clean: it goes. Flagged: the person is asked. Only when
// the check is unsure does the deep tier decide, once, as the tiebreaker.
// A check the agent could not make (it is away, a failed call) is made again after this long, this many times; then the
// person is asked. A usage limit is not counted: it waits for the reset and carries on.
export const VACATION_REVIEW_RETRY_MS = 15_000;
export const VACATION_REVIEW_TRIES = 8;
// How long after a limit's reset the check is made again.
export const VACATION_AFTER_RESET_MS = 60_000;
// When a limit names no reset, the check is made again after this long.
export const VACATION_UNKNOWN_RESET_MS = 15 * 60_000;
// Timely: a trivial message is answered in about this long, any other reply in about the second.
export const VACATION_TRIVIAL_TARGET_MS = 30_000;
export const VACATION_REPLY_TARGET_MS = 2 * 60_000;
// The most one history search may take: the draft goes ahead without what it did not find in time.
export const VACATION_SEARCH_MS = 8_000;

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
// bot: a message to the companion itself (a tag of it, or a direct message to it) from someone who may not give it work.
// Never: bots, the person themselves, edits and other service messages, and a channel message that only hit @channel,
// @here or @everyone (it holds no mention of the person).
export type Scope = 'dm' | 'group' | 'mention' | 'thread' | 'bot';

export interface Seen {
  channelType: string;
  user: string;
  owner: string;
  text: string;
  bot: boolean;
  subtype: string;
  inThread: boolean; // a reply in a thread the person is part of (started, or wrote in)
  toBot?: boolean; // it tags the companion, or is in the companion's own direct message
}

const PLAIN_SUBTYPES = new Set(['', 'thread_broadcast', 'file_share']);
const NAMES_SOMEONE = /<@[UW][A-Z0-9_]+>/;

export function scopeOf(m: Seen): Scope | null {
  if (m.bot || !m.user || !m.owner || m.user === m.owner || !PLAIN_SUBTYPES.has(m.subtype)) return null;
  if (m.toBot) return ['im', 'mpim', 'channel', 'group'].includes(m.channelType) ? 'bot' : null;
  if (m.channelType === 'im') return 'dm';
  if (m.channelType === 'mpim') return 'group';
  if (m.channelType !== 'channel' && m.channelType !== 'group') return null;
  if (m.text.includes(`<@${m.owner}>`)) return 'mention';
  // a reply that names somebody else is for them, not for the person
  return m.inThread && !NAMES_SOMEONE.test(m.text) ? 'thread' : null;
}

// Whether the person's chosen places include where this message came from: direct and group messages are one choice, a
// channel's messages need that channel picked. A message to the companion itself is in every place it can see: the places
// limit only what is addressed to the person.
export function inPlaces(v: Vacation, scope: Scope, channel: string): boolean {
  if (scope === 'bot') return true;
  return scope === 'mention' || scope === 'thread' ? v.places.includes(channel) : v.places.includes(PLACE_DMS);
}

// What each scope is called in a line of the activity list.
export const SCOPE_WORDS: Record<Scope, string> = {
  dm: 'a direct message',
  group: 'a group message',
  mention: 'a mention',
  thread: 'a reply in their thread',
  bot: 'a message to the companion',
};

// --- the check of a draft -------------------------------------------------------------------------------------------------

export interface Check {
  verdict: 'clean' | 'flag' | 'unsure';
  why: string;
}

// A check's answer: one JSON object somewhere in its words. null when there is none or it says nothing usable.
export function parseCheck(answer: string): Check | null {
  const open = answer.indexOf('{');
  const close = answer.lastIndexOf('}');
  if (open < 0 || close <= open) return null;
  let value: unknown;
  try {
    value = JSON.parse(answer.slice(open, close + 1));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const verdict = v['verdict'];
  if (verdict !== 'clean' && verdict !== 'flag' && verdict !== 'unsure') return null;
  return { verdict, why: typeof v['why'] === 'string' ? v['why'].trim().slice(0, 500) : '' };
}

// What goes at once when the matter is the person's to answer: it says they are away and that it was passed to them, and
// nothing of what was asked or drafted. `until` is a day ("Dec 20") or ''.
export function holdingText(person: string, until: string): string {
  const name = firstName(person) || person;
  return `${name} is away${until ? ` until ${until}` : ''}. I've passed this to them and they'll get back to you.`;
}

// What goes at once when the reply itself will take longer (the agent is out of usage until a reset): the reply follows.
export function waitingText(person: string, until: string): string {
  const name = firstName(person) || person;
  return `${name} is away${until ? ` until ${until}` : ''}. A reply is on its way and may take a little longer than usual.`;
}

// What the code finds wrong with a reply's text whatever the check said ([] when nothing): it is long, or it points at
// another conversation (a reference to one could carry its content over).
export function textProblems(text: string): string[] {
  const found: string[] = [];
  if (text.length > VACATION_AUTO_MAX_CHARS) found.push('it is long');
  if (/<#[CG][A-Z0-9]+|slack\.com\/archives\//i.test(text)) found.push('it points at another conversation');
  return found;
}

// --- the cheap first look: only a message that asks nothing is answered without the full process -------------------------

// Messages from one person in one conversation are answered once. A message waits only while more are arriving: the
// conversation is handled VACATION_SETTLE_MS after its last message, and never later than VACATION_BATCH_MAX_MS after its first.
export const VACATION_SETTLE_MS = 3000;
export const VACATION_BATCH_MAX_MS = 20_000;

// Whether a conversation collected from `first` to `last` (epoch ms) is ready to be handled at `now`.
export function batchReady(first: number, last: number, now: number): boolean {
  return now - last >= VACATION_SETTLE_MS || now - first >= VACATION_BATCH_MAX_MS;
}

export interface Triage {
  trivial: boolean; // a greeting, thanks, an FYI or "are you around?": nothing in it asks the person for anything
  why: string;
}

// What is assumed when the first look gave nothing usable: the full process.
export const TRIAGE_UNKNOWN: Triage = { trivial: false, why: 'the first look gave no verdict' };

// The first look's answer: one JSON object somewhere in its words; null when there is none or it says nothing usable.
export function parseTriage(answer: string): Triage | null {
  const open = answer.indexOf('{');
  const close = answer.lastIndexOf('}');
  if (open < 0 || close <= open) return null;
  let value: unknown;
  try {
    value = JSON.parse(answer.slice(open, close + 1));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v['trivial'] !== 'boolean') return null;
  return { trivial: v['trivial'], why: typeof v['why'] === 'string' ? v['why'].trim().slice(0, 300) : '' };
}

// The whole reply to a trivial message, from a template: the person is away and will see it, and their own note. Nothing
// is said on their behalf.
export function awayText(person: string, until: string, note: string): string {
  const name = firstName(person) || person;
  return `${name} is away${until ? ` until ${until}` : ''} and will see this when back.${note ? ` ${note.trim()}` : ''}`;
}
