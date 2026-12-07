// What T3 writes about itself in its userdata folder (~/.t3/userdata): the running server's start and version, its
// environment id and its settings. Read wherever that folder is mounted (the agent, the companion's read-only view).
import { accessSync, constants, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { epoch } from '@agentlab/t3db';

export type Json = Record<string, unknown>;

export function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

export function readJson(path: string): Json {
  const text = readText(path);
  if (text === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// When the running T3 server started, from its runtime file in T3's userdata folder (epoch s, 0 when it says none).
export function serverStarted(userdata: string): number {
  try {
    return epoch(readJson(join(userdata, 'server-runtime.json'))['startedAt']);
  } catch {
    return 0; // not a T3 time
  }
}

// The running server's own t3: a newer installed CLI refuses its database until the server restarts onto it.
export function binary(home: string): string {
  const v = str(readJson(join(home, 'userdata', 'server-runtime.json'))['serverVersion']);
  if (!v || v.includes('/')) return 't3';
  const path = join(home, 'runtime', 'versions', v, 't3');
  try {
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return 't3';
  }
}

// T3's environment id, for links into its app ('' until T3 has run).
export function environmentId(userdata: string): string {
  return (readText(join(userdata, 'environment-id')) ?? '').trim();
}

export function settings(userdata: string): Json {
  return readJson(join(userdata, 'settings.json'));
}

// T3's model manifest (its current models per driver, strongest first).
export function manifest(userdata: string): Json {
  return readJson(join(userdata, 'model-manifest.json'));
}
