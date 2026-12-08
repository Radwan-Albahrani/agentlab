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

// A count and its noun: "1 file", "3 files".
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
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
