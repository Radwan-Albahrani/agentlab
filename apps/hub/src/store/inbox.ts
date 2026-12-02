// Each person's snoozed Needs-you rows (<data>/inbox/<email>.json, {row key: until epoch}): out of their inbox until
// then, still waiting (the counts keep them). Only snoozing: nothing here answers a decision.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { now } from '../shapes.ts';
import { readObject, Refusal, writeJson } from './files.ts';

export const MAX_DAYS = 7; // the furthest "later" a row can be put off

// A person's file name: the email made safe as a name (it can't reach outside its folder).
export function safeName(person: string): string {
  return person
    .toLowerCase()
    .replace(/[^a-z0-9@._+-]/g, '_')
    .replace(/^\.+/, '');
}

export class Inbox {
  readonly folder: string;

  constructor(data: string) {
    this.folder = join(data, 'inbox');
  }

  private path(person: string): string {
    return join(this.folder, `${safeName(person)}.json`);
  }

  // {row key: until} for the rows still put off.
  snoozed(person: string): Record<string, number> {
    const t = now();
    const out: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [k, v] of Object.entries(readObject(this.path(person)))) {
      if (typeof v === 'number' && v > t) out[k] = v;
    }
    return out;
  }

  // Puts the row off until `until` (at most MAX_DAYS ahead); 0 or a time passed brings it back now.
  snooze(person: string, key: string, until: number): string {
    if (!key || key.length > 300) throw new Refusal('Which row?');
    const at = Math.min(until, now() + MAX_DAYS * 86400);
    const rows = this.snoozed(person);
    if (at > now()) rows[key] = at;
    else delete rows[key];
    mkdirSync(this.folder, { recursive: true });
    writeJson(this.path(person), rows);
    return Object.hasOwn(rows, key) ? 'Put off for later.' : 'Back in your inbox.';
  }
}
