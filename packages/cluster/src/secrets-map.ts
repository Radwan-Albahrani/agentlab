// The one registry of the files in <data>/secrets (secrets-map.json): what each is, who uses it, what changes when it
// does, and for a companion's own files which chat apps need them and whether it starts without them.
import { z } from 'zod';
import map from './secrets-map.json' with { type: 'json' };
import { CHAT_APPS, type ChatApp } from './chat-apps.ts';

export const SecretEntry = z.object({
  label: z.string(),
  used_by: z.array(z.string()),
  apply: z.array(z.union([z.object({ copy: z.string() }), z.object({ restart: z.string() })])),
  about: z.string(),
  how: z.string(),
  note: z.string().optional(),
  companion_apps: z.array(z.enum(CHAT_APPS)).optional(), // only companions on these apps have it
  group: z.enum(['slack', 'telegram', 'whatsapp', 'github', 'notes']).optional(), // what it connects; none: not the owner's to set
  required: z.boolean().optional(), // the companion does not start without it
  generated: z.boolean().optional(), // agentctl writes it itself
});
export type SecretEntry = z.infer<typeof SecretEntry>;

export const SecretsMap = z.record(z.string(), SecretEntry);
export type SecretsMap = z.infer<typeof SecretsMap>;

const { _about: _ignored, ...entries } = map;
export const SECRETS: SecretsMap = SecretsMap.parse(entries);

const COMPANION_PREFIX = 'companions/{companion}/';

// A companion's own secret files: {file name: entry}, in the map's order.
export function companionEntries(secrets: SecretsMap = SECRETS): [string, SecretEntry][] {
  return Object.entries(secrets)
    .filter(([key]) => key.startsWith(COMPANION_PREFIX))
    .map(([key, entry]) => [key.slice(COMPANION_PREFIX.length), entry]);
}

// The files the owner of a companion on these apps sets: each app's own, app by app, then the shared ones.
export function companionKeys(apps: readonly ChatApp[], secrets: SecretsMap = SECRETS): string[] {
  const own = companionEntries(secrets).filter(([, e]) => e.group);
  const perApp = apps.flatMap((app) => own.filter(([, e]) => e.companion_apps?.includes(app)).map(([f]) => f));
  const shared = own.filter(([, e]) => !e.companion_apps).map(([f]) => f);
  return [...perApp, ...shared];
}

// The files a companion on these apps cannot start without.
export function requiredSecrets(apps: readonly ChatApp[], secrets: SecretsMap = SECRETS): string[] {
  return companionEntries(secrets)
    .filter(([, e]) => e.required && e.companion_apps?.some((a) => apps.includes(a)))
    .map(([f]) => f);
}
