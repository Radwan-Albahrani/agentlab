// What a companion's settings.json value may hold, entry by entry, and the file's one format (the hub and the bot write
// the same bytes for the same values). The host checks an agent's settings request with it, naming what it refused.
// Its home is @agentlab/companion-store's settings-rule.ts once that lands; this file then goes.

// A person's id in the chat app: Slack U.., Telegram a number (a group chat's may be negative), WhatsApp a person's JID.
export const PERSON_ID = /^(?:-?[A-Za-z0-9_]{1,40}|\d{5,20}@(?:s\.whatsapp\.net|lid))$/;
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export interface Field {
  key?: string;
  type?: string;
  default?: unknown;
  options?: { value: unknown }[];
}

// An id as text: a whole number reads as its digits (Telegram ids saved as JSON numbers), anything else but text as ''.
function idOf(value: unknown): string {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value);
  return typeof value === 'string' ? value : '';
}

function textOf(pair: unknown, key: string): string {
  return idOf(
    typeof pair === 'object' && pair !== null && !Array.isArray(pair)
      ? (pair as Record<string, unknown>)[key]
      : undefined,
  ).trim();
}

// Python's truth: empty lists, objects and text, 0 and null are false.
function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object' && value !== null) return Object.keys(value).length > 0;
  return Boolean(value);
}

function shown(value: unknown): string {
  const unwritable = value === undefined || typeof value === 'function' || typeof value === 'symbol'; // no JSON for these
  const text = typeof value === 'string' ? `'${value}'` : unwritable ? 'None' : JSON.stringify(value);
  return text.slice(0, 60);
}

// [the value as its field's type keeps it, why each part of it was refused]. A choice that is not an option reads as the
// field's default; people and links keep their good entries (a value that is no list: none); bool is any value as a
// bool; text is taken as it is. `app` names the chat app in the reasons.
export function normalise(field: Field, value: unknown, app = 'Slack'): [unknown, string[]] {
  switch (field.type) {
    case 'choice': {
      if ((field.options ?? []).some((o) => o.value === value)) return [value, []];
      return [field.default, ['Not one of the options.']];
    }
    case 'bool':
      return [truthy(value), []];
    case 'people': {
      if (!Array.isArray(value)) return [[], ['Expected a list of people.']];
      const people = (value as unknown[]).map(idOf).filter((p) => PERSON_ID.test(p));
      const refused = (value as unknown[])
        .filter((u) => !people.includes(idOf(u)))
        .map((u) => `Not a ${app} person: ${shown(u)}`);
      return [people, refused];
    }
    case 'links': {
      if (!Array.isArray(value)) return [[], [`Expected a list of GitHub and ${app} pairs.`]];
      const pairs: { github: string; slack: string }[] = [];
      const refused: string[] = [];
      for (const pair of value as unknown[]) {
        const login = textOf(pair, 'github');
        const person = textOf(pair, 'slack'); // `slack`: any app's id (an older key)
        if (GITHUB_LOGIN.test(login) && PERSON_ID.test(person)) pairs.push({ github: login, slack: person });
        else refused.push(`Each pair needs a GitHub username and a ${app} person.`);
      }
      return [pairs, refused];
    }
    case undefined:
    default:
      return [value, []];
  }
}

// settings.json's text: one-space indent, non-ASCII escaped, as Python's json.dumps(indent=1) writes it.
export function dumps(settings: Record<string, unknown>): string {
  const text = JSON.stringify(settings, null, 1).replace(
    /[\u007f-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `${text}\n`;
}
