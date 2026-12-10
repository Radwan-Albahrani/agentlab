// Text helpers several apps share.

// What went wrong, in words: an error's message, a plain value as text, an object as JSON.
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error !== 'object' || error === null) return String(error);
  try {
    return JSON.stringify(error);
  } catch {
    return 'an object that refers to itself'; // a cycle: no JSON
  }
}

// A count and its noun: "1 file", "3 files"; `many` is the plural when adding an s is wrong ("1 process", "2 processes").
export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

// The first 7 characters of a commit SHA, as people read them.
export const shortSha = (sha: string): string => sha.slice(0, 7);

// The package's own name for a held entry: npm:zod -> zod.
export function shortName(name: string): string {
  return name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
}

// An image's tag for a held image reference (gtstef/filebrowser:2.1.0-stable@sha256:... -> 2.1.0-stable).
export function shortVersion(version: string): string {
  const named = version.split('@')[0] ?? version;
  return named.includes(':') ? named.slice(named.lastIndexOf(':') + 1) : named;
}

// Text matched literally inside a RegExp, with or without the u flag.
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Whether `text` names `name` as a whole word, a repository's or project's way: not inside a longer run of word
// characters and dashes.
export function namesWord(name: string, text: string, { ignoreCase = false } = {}): boolean {
  return new RegExp(`(?<![\\w-])${escapeRegExp(name)}(?![\\w-])`, ignoreCase ? 'i' : '').test(text);
}
