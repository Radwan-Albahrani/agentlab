// The event of a message or an edit ("event" in the agent's item), read and checked. The chat app posts it.
import type { EventSpec } from '@agentlab/core/channels';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { z } from 'zod';

const When = z.iso.datetime({ offset: true });
const words = (most: number) => z.string().trim().min(1).max(most);

const Written = z.strictObject({
  name: words(100),
  start: When,
  end: When.optional(),
  place: z
    .strictObject({
      name: words(100),
      address: words(200).optional(),
      lat: z.number().min(-90).max(90).optional(),
      lng: z.number().min(-180).max(180).optional(),
    })
    .optional(),
  about: words(2000).optional(),
  reminder: z.number().int().min(0).max(10_080).optional(), // minutes before
  cancelled: z.boolean().optional(),
});

const SHAPE =
  '"event" is {"name", "start", "end"?, "place"?: {"name", "address"?, "lat"?, "lng"?}, "about"?, "reminder"? (minutes' +
  ' before)}, with "start" and "end" written with their offset, like "2027-01-02T16:00:00+01:00"';

// [the event or null when the item has none, '' or why it can't go]. change: it replaces one already sent.
export function parseEvent(
  raw: Record<string, unknown>,
  change: boolean,
  now = Date.now(),
): [EventSpec | null, string] {
  if (raw['event'] === undefined) return [null, ''];
  const read = Written.safeParse(raw['event']);
  if (!read.success) return [null, `${SHAPE} (wrong: ${read.error.issues[0]?.path.join('.') || 'event'})`];
  const { start, end, place, about, reminder, cancelled } = read.data;
  const from = Date.parse(start);
  const until = end ? Date.parse(end) : undefined;
  if (cancelled && !change) return [null, 'only an event already sent can be cancelled'];
  if (!cancelled && from <= now) return [null, `the event's start (${start}) is in the past`];
  if (from > now + 366 * DAY_MS) return [null, `the event's start (${start}) is over a year away: check the date`];
  if (until !== undefined && until <= from) return [null, "the event's end is not after its start"];
  if (place && (place.lat === undefined) !== (place.lng === undefined))
    return [null, 'a place has both "lat" and "lng", or neither'];
  const event: EventSpec = {
    name: read.data.name,
    start: from,
    ...(until === undefined ? {} : { end: until }),
    ...(place ? { place: JSON.parse(JSON.stringify(place)) as NonNullable<EventSpec['place']> } : {}),
    ...(about ? { about } : {}),
    ...(reminder === undefined ? {} : { reminder }),
    ...(cancelled ? { cancelled } : {}),
  };
  return [event, ''];
}
