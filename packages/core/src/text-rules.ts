// Small text rules the web app, the backend and agentctl share.

/** A count and its noun: "1 file", "3 files"; `many` is the plural when adding an s is wrong ("2 processes"). */
export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

/** Text as one line: trimmed, with each run of white space made one space. */
export function oneLine(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** An age in seconds as a reason says it: whole days from a day on ("3 d"), else hours, at least one ("5 h"). */
export function ageText(seconds: number): string {
  const day = 24 * 3600;
  return seconds >= day ? `${Math.floor(seconds / day)} d` : `${Math.max(1, Math.round(seconds / 3600))} h`;
}

/** Text as a slug: accents dropped, lower case, runs of other characters one dash, no dash at either end, cut to `max`. */
export function slugify(text: string, max: number): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}

/** How long ago something was, in whole minutes: "5 min ago" (never negative). */
export function minutesAgo(seconds: number): string {
  return `${Math.max(0, Math.round(seconds / 60))} min ago`;
}
