// WhatsApp's events as agentlab's bridge (apps/backend/docker/gowa) says them: what is sent to it, and what is read back.
import type { EventSpec } from '@agentlab/core/channels';
import { asRecord as rec, asScalarString as str } from '../../utils/json.ts';
import { eventWords, type Attendance } from '../events.ts';

type Json = Record<string, unknown>;

export const NO_EVENTS =
  "this WhatsApp bridge can't send events yet: agentlab's build of it isn't running (agentctl images build says why)";
export const EVENT_MARK = '📅 Event: '; // how the bridge keeps an event's message as text

// An event read from WhatsApp. invite: its id on WhatsApp's servers, which alone have its guest list.
export type EventRead = EventSpec & { invite?: string };

// The bridge's request body for an event.
export function eventBody(e: EventSpec): Json {
  const { place } = e;
  return {
    name: e.name,
    start_time: Math.floor(e.start / 1000),
    ...(e.end ? { end_time: Math.floor(e.end / 1000) } : {}),
    ...(e.about ? { description: e.about } : {}),
    ...(place
      ? {
          location: {
            name: place.name,
            ...(place.address ? { address: place.address } : {}),
            ...(place.lat === undefined ? {} : { latitude: place.lat, longitude: place.lng }),
          },
        }
      : {}),
    ...(e.reminder === undefined ? {} : { reminder_offset_sec: e.reminder * 60 }),
    ...(e.cancelled ? { canceled: true } : {}),
  };
}

// An event the bridge said (a webhook's or its read route's), null when it is none.
export function eventOf(value: unknown): EventRead | null {
  const e = rec(value);
  const start = Number(e['start_time']) * 1000;
  if (!start) return null;
  const at = rec(e['location']);
  const lat = Number(at['latitude'] || 0);
  const lng = Number(at['longitude'] || 0);
  const place = {
    name: str(at['name']),
    ...(at['address'] ? { address: str(at['address']) } : {}),
    ...(lat || lng ? { lat, lng } : {}),
  };
  return {
    name: str(e['name']),
    start,
    ...(e['end_time'] ? { end: Number(e['end_time']) * 1000 } : {}),
    ...(e['location'] ? { place } : {}),
    ...(e['description'] ? { about: str(e['description']) } : {}),
    ...(e['canceled'] ? { cancelled: true } : {}),
    ...(e['invite_id'] ? { invite: str(e['invite_id']) } : {}),
  };
}

// The words of an event invite whose guest list could not be read; the note keeps the agent from guessing.
export function inviteWords(event: EventRead, unread?: string): string {
  const note =
    unread === 'gone'
      ? 'WhatsApp says this event was deleted, or the owner is no longer invited: there is no guest list.'
      : "WhatsApp didn't give the guest list just now: who is coming is unknown. Reading it again later may work; the event in WhatsApp shows it.";
  return `${eventWords(event)}\n${note}`;
}

const MANY = 40; // of a group's members who have not answered, named one by one up to this

// The words of an event read from the bridge: who made it, and who is coming. `named` gives a person's name.
export function eventReport(
  got: Json,
  named: (jid: string, given?: string) => string,
  own: ReadonlySet<string>,
  quoted: EventRead | null,
): string {
  const event = eventOf(got['event']) ?? quoted;
  if (!event) return '';
  if (event.invite && got['invited'] !== true) return inviteWords(event, str(got['unread']));
  const said = (Array.isArray(got['answers']) ? got['answers'] : []).map(rec);
  // WhatsApp marks who made the event as going, with no answer of their own until they change it
  const creator = str(got['creator']);
  const mine = own.has(creator);
  const byCreator = (jid: string): boolean => jid === creator || (mine && own.has(jid));
  const answers =
    !creator || said.some((a) => byCreator(str(a['jid']))) ? said : [{ jid: creator, response: 'going' }, ...said];
  const complete = got['complete'] === true;
  const of = (response: string): string[] =>
    answers
      .filter((a) => a['response'] === response)
      .map(
        (a) =>
          `${named(str(a['jid']), str(a['name']))}${Number(a['guests']) ? ` (+${Number(a['guests'])} guests)` : ''}`,
      );
  const members = (Array.isArray(got['members']) ? got['members'] : []).map(str);
  const answered = new Set(answers.map((a) => str(a['jid'])));
  // the owner's account is listed by each of its ids
  const silent = members.filter((m) => !answered.has(m) && !byCreator(m)).map((m) => named(m));
  const waiting = [...silent, ...of('no_answer')];
  const who: Attendance = {
    ...(creator ? { creator: named(creator) } : {}),
    going: of('going'),
    maybe: of('maybe'),
    cantGo: of('not_going'),
    complete,
    ...(complete && (members.length || event.invite) && waiting.length <= MANY ? { waiting } : {}),
  };
  return eventWords(event, who);
}
