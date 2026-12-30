// Locations and contact cards as words: how one someone sends reads, and how one looks where an app has no such message.

export const mapsLink = (lat: number, lng: number): string => `https://maps.google.com/?q=${lat},${lng}`;

export function locationWords(name: string, address: string, lat: number, lng: number): string {
  const place = [name, address].map((s) => s.trim()).filter(Boolean);
  return `Location: ${[...place, `${lat}, ${lng}`, mapsLink(lat, lng)].join(' — ')}`;
}

export function contactWords(name: string, phone = ''): string {
  const number = phone.trim() ? ` (${phone.trim()})` : '';
  return `Contact card: ${name.trim() || 'no name'}${number}`;
}

// A bridge's summary of someone's card ("Contact: Alex (+49 …)") without its number.
export function withoutCardNumber(text: string): string {
  if (!/^Contacts?:/.test(text)) return text;
  return text.replace(/\s*\(?\+?\d[\d\s().-]{4,}\d\)?/g, '').replace(/^(Contacts?):$/, '$1 shared');
}
