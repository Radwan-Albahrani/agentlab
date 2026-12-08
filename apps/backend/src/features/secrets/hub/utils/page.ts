// The Secrets page and the changes to a secret.
import { asString as str } from '@agentlab/platform/utils/json';
import { mineSecret } from '../../../../hub/ctx.ts';
import { Forbidden, type Json } from '../../../../hub/routes.ts';
import type { View } from '../../../../hub/screens/common.ts';
import { Refusal } from '../../../../utils/answer.ts';
import type { Hub } from '../../../../entry/hub/hub.ts';
import type { SecretRow } from '../service.ts';

// The name of a secret this admin may open: another person's companion's secrets are refused.
export function ownSecret(v: View, name: string): string {
  if (!mineSecret(v.ctx, name)) throw new Forbidden();
  return name;
}

export function effect(s: SecretRow): string {
  if (!s.known) return 'Not mapped yet: nothing happens on change.';
  const parts: string[] = [];
  for (const r of s.apply) {
    if ('copy' in r) parts.push('copied into the agent');
    else if (r['restart'] !== undefined) parts.push(`restarts ${r['restart'].replace(/-+$/, '')}`);
  }
  return parts.length ? `On change: ${parts.join(', ')}.` : s.note || 'Read when used: nothing to apply.';
}

// What a change does, as filter categories: restart, copy, read or unmapped.
export function kinds(s: SecretRow): string[] {
  if (!s.known) return ['unmapped'];
  const found = new Set<string>();
  for (const r of s.apply) {
    if ('copy' in r) found.add('copy');
    else if ('restart' in r) found.add('restart');
  }
  return found.size ? [...found].sort() : ['read'];
}

export async function secrets(v: View): Promise<Json> {
  const mine = v.hub.secrets.all().filter((s) => mineSecret(v.ctx, s.name));
  const items = mine.map((s) => ({
    name: s.name,
    label: s.label,
    used_by: s.used_by,
    about: s.about,
    how: s.how,
    modified: s.modified,
    versions: s.versions,
    group: s.group,
    effect: effect(s),
    kinds: kinds(s),
  }));
  const events = (await v.hub.host.snapshot()).events.filter((e) => e.kind === 'secret').slice(0, 20);
  return { items, events };
}

export function secret(h: Hub, what: string, b: Json): string {
  const name = str(b['name']);
  if (what === 'save')
    return h.secrets.save(name, str(b['value'])) ? `${name} saved; it applies within 30 s.` : 'No change.';
  if (what === 'create') {
    h.secrets.save(name, str(b['value']), true);
    return `${name} added.`;
  }
  if (what === 'delete') {
    h.secrets.delete(name);
    return `${name} deleted (a copy stays in its versions).`;
  }
  if (typeof b['version'] !== 'string') throw new Refusal('Which version?');
  h.secrets.restore(name, b['version']);
  return `${name} restored; it applies within 30 s.`;
}
