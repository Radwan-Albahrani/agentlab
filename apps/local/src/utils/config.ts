// The saved setup: what to share, how it is reached, its port and its token. It holds secrets (the token, a tunnel's
// token), so the folder is 0700 and the file 0600 from its creation; the address and token stay across restarts.
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { CONNECTOR_NAME, LocalLevelSchema, LocalWaySchema } from '@agentlab/core/local';
import { readJson, writeSecret } from '@agentlab/platform/files';
import { configDir, configFile } from './paths.ts';

export const DEFAULT_PORT = 8000;

export const ConfigSchema = z.object({
  version: z.literal(1),
  name: z.string().regex(CONNECTOR_NAME), // the connector's name in the hub
  level: LocalLevelSchema,
  folders: z.array(z.string().min(1)), // files only: what it may read and change
  way: LocalWaySchema,
  port: z.int().min(1).max(65535),
  token: z.string().regex(/^[0-9a-f]{64}$/),
  hub: z.string().default(''), // this agent's sign-ins page, where the link opens the add-connector form
  address: z.string().default(''), // the connector address its last start was checked at
  ngrok: z.object({ authtoken: z.string().min(1) }).optional(),
  cloudflare: z.object({ token: z.string().min(1), hostname: z.string().min(1) }).optional(),
});
export type Config = z.infer<typeof ConfigSchema>;

export const newToken = (): string => randomBytes(32).toString('hex');

export function loadConfig(dir = configDir()): Config | undefined {
  return readJson(configFile(dir), ConfigSchema);
}

export function saveConfig(config: Config, dir = configDir()): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  writeSecret(configFile(dir), JSON.stringify(ConfigSchema.parse(config), null, 2));
}

export function forgetConfig(dir = configDir()): void {
  rmSync(dir, { recursive: true, force: true });
}
