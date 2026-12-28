// A note's words as they may reach a lock screen: one line, no control or direction-changing characters.

// bidi overrides and isolates, zero-width marks (but the joiner emoji are built with)
const HIDDEN = /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

export const plainLine = (text: string): string =>
  text
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .replace(HIDDEN, '')
    .trim();

// An http(s) or T3 app link with no login in it, as URL writes it; null otherwise.
export function cleanLink(link: string): string | null {
  const url = URL.parse(link);
  if (!url || !['https:', 'http:', 't3code:'].includes(url.protocol) || url.username || url.password) return null;
  return url.href;
}
