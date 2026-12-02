// What a settings.json value may hold (Field's types), entry by entry, and the file's one format: the companion reads
// settings with it (keeping the good entries), the hub writes them (refusing the value if anything was refused) and so
// does the host for an agent's request (naming what it refused).
import type { Field } from './tables.ts';

// A person's id in the chat app: Slack U.., Telegram a number (a group's may be negative), WhatsApp a person's JID (by
// number or hidden id); `_` too, as ids like U_OWNER were always taken.
export const PERSON_ID = /^(?:-?[A-Za-z0-9_]{1,40}|\d{5,20}@(?:s\.whatsapp\.net|lid))$/;
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export interface GithubPair {
  github: string;
  slack: string; // any app's person id (the key's first name)
}

// An id as text: a number reads as its digits (Telegram ids saved as JSON numbers), anything else but text as ''.
function idOf(value: unknown): string {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  return typeof value === 'string' ? value : '';
}

function textOf(pair: unknown, key: string): string {
  const value =
    typeof pair === 'object' && pair !== null && !Array.isArray(pair)
      ? (pair as Record<string, unknown>)[key]
      : undefined;
  return idOf(value).trim();
}

// Python's repr of a refused entry, cut to 60 characters, as the reasons always read.
function shown(value: unknown): string {
  const text =
    typeof value === 'string' ? `'${value}'` : ((JSON.stringify(value) as string | undefined) ?? String(value));
  return text.slice(0, 60);
}

// [the value as its field's type keeps it, why each part of it was refused]. A choice that is not an option reads as the
// field's default; people and links keep their good entries (a value that is no list: none); bool is any value as a
// bool; text is taken as it is. `app` names the chat app in the reasons.
export function normalise(field: Field, value: unknown, app = 'Slack'): [unknown, string[]] {
  switch (field.type) {
    case 'choice':
      if ((field.options ?? []).some((o) => o.value === value)) return [value, []];
      return [field.default, ['Not one of the options.']];
    case 'bool':
      return [truthy(value), []];
    case 'people': {
      if (!Array.isArray(value)) return [[], ['Expected a list of people.']];
      const people = value.map(idOf).filter((p) => PERSON_ID.test(p));
      const refused = value.filter((u) => !people.includes(idOf(u))).map((u) => `Not a ${app} person: ${shown(u)}`);
      return [people, refused];
    }
    case 'links': {
      if (!Array.isArray(value)) return [[], [`Expected a list of GitHub and ${app} pairs.`]];
      const pairs: GithubPair[] = [];
      const refused: string[] = [];
      for (const pair of value) {
        const login = textOf(pair, 'github');
        const person = textOf(pair, 'slack');
        if (GITHUB_LOGIN.test(login) && PERSON_ID.test(person)) pairs.push({ github: login, slack: person });
        else refused.push(`Each pair needs a GitHub username and a ${app} person.`);
      }
      return [pairs, refused];
    }
    case 'text':
      return [value, []];
  }
}

// Python's bool(): empty text, 0, empty lists and objects, null are false.
function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object' && value !== null) return Object.keys(value).length > 0;
  return Boolean(value);
}

// settings.json's text: whoever writes it, the same bytes for the same values (one-space indent, a trailing newline,
// non-ASCII escaped as Python's json.dumps did).
export function dumps(settings: Record<string, unknown>): string {
  const text = JSON.stringify(settings, null, 1).replace(
    /[\u0080-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `${text}\n`;
}
