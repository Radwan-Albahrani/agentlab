// The map pin or contact card of a message ("location", "contact" in the agent's item): read and put into words. The
// person of a card is looked up in posts.ts.
import type { Share } from '@agentlab/core/channels';
import { isRecord } from '@agentlab/core/json';
import { mapsLink } from '@agentlab/platform/chat/share';
import { pyStr as str } from '@agentlab/platform/utils/json';

const PHONE = /^\+?[1-9]\d{6,14}$/; // with its country code, once spaces and dashes are gone

const coordinate = (value: unknown, most: number): number | null => {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof n === 'number' && Math.abs(n) <= most ? n : null;
};

// [the share or null when the item names none, '' or why it can't be used]
export function parseShare(raw: Record<string, unknown>): [Share | null, string] {
  const location = raw['location'];
  const contact = raw['contact'];
  if (location !== undefined && contact !== undefined)
    return [null, 'one message carries a location or a contact, not both'];
  if (location !== undefined) {
    const at = isRecord(location) ? location : {};
    const name = str(at['name'] ?? '')
      .trim()
      .slice(0, 200);
    const address = str(at['address'] ?? '')
      .trim()
      .slice(0, 300);
    const lat = coordinate(at['lat'], 90);
    const lng = coordinate(at['lng'], 180);
    if (!name || lat === null || lng === null)
      return [null, '"location" needs a "name" and the numbers "lat" (-90 to 90) and "lng" (-180 to 180)'];
    return [{ kind: 'location', name, address, lat, lng }, ''];
  }
  if (contact !== undefined) {
    const who = isRecord(contact) ? contact : {};
    const name = str(who['name'] ?? '')
      .trim()
      .slice(0, 200);
    const phone = str(who['phone'] ?? '').replace(/[\s().-]/g, '');
    if (!name) return [null, '"contact" needs the person\'s "name"'];
    if (phone && !PHONE.test(phone)) return [null, '"phone" of "contact" needs the number with its country code'];
    return [{ kind: 'contact', name, ...(phone ? { phone } : {}) }, ''];
  }
  return [null, ''];
}

// The text of a message that came with none, so it is signed and says what follows.
export function shareCaption(share: Share): string {
  return share.kind === 'location' ? share.name : `${share.name}'s contact card`;
}

// What goes out besides the text, for the owner's preview.
export function shareLine(share: Share): string {
  if (share.kind === 'contact') {
    const number = share.phone ? ` (${share.phone})` : ''; // the agent wrote this one: the owner checks it
    return `_With the contact card of ${share.name}${number}_`;
  }
  const place = [share.name, share.address].filter(Boolean).join(', ');
  return `_With a map pin: ${place} · [map](${mapsLink(share.lat, share.lng)})_`;
}
