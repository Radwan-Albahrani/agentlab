// The saved setup: what to share, its port, its token and which hub's relay it reports to. It holds the token, so the
// folder is 0700 and the file 0600 from its creation. An install from before the relay (version 1: it was reached by
// Tailscale, ngrok or a Cloudflare Tunnel) is read as version 2 with its token, folders and name kept and no hub yet:
// the hub's command pairs it, and the connector keeps working with the same token.
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { COMPUTER_ID, CONNECTOR_NAME } from '@agentlab/core/local-rules';
import { ComputerToken, LocalLevelSchema } from '@agentlab/core/local';
import { readJson, writeSecret } from '@agentlab/platform/files';
import { configDir, configFile } from '@/core/utils/paths.ts';

export const DEFAULT_PORT = 8000;

const Shared = {
  name: z.string().regex(CONNECTOR_NAME), // what the hub calls this computer
  level: LocalLevelSchema,
  folders: z.array(z.string().min(1)), // files only: what it may read and change
  port: z.int().min(1).max(65535),
  token: ComputerToken,
};

export const ConfigSchema = z.object({
  version: z.literal(2),
  ...Shared,
  hub: z.string().default(''), // the hub's public relay address; '' until paired
  id: z.union([z.literal(''), z.string().regex(COMPUTER_ID)]).default(''), // this computer's id on the relay
});
export type Config = z.infer<typeof ConfigSchema>;

const ConfigV1 = z.object({ version: z.literal(1), ...Shared });

export const newToken = (): string => randomBytes(32).toString('hex');

export const paired = (c: Config): boolean => c.hub !== '' && c.id !== '';

export function loadConfig(dir = configDir()): Config | undefined {
  const read = readJson(configFile(dir), z.union([ConfigSchema, ConfigV1]));
  if (!read) return undefined;
  if (read.version === 2) return read;
  const moved: Config = {
    version: 2,
    name: read.name,
    level: read.level,
    folders: read.folders,
    port: read.port,
    token: read.token,
    hub: '',
    id: '',
  };
  saveConfig(moved, dir);
  return moved;
}

export function saveConfig(config: Config, dir = configDir()): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  writeSecret(configFile(dir), JSON.stringify(ConfigSchema.parse(config), null, 2));
}

export function forgetConfig(dir = configDir()): void {
  rmSync(dir, { recursive: true, force: true });
}
