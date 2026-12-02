// What the host's dependency upgrades (the deps-upgrade job, apps/host) left in <data>/state/deps, for status and
// doctor: the last run's outcome and the packages held back at a version that failed a check.
import { join } from 'node:path';
import type { Cluster } from './config.ts';
import { isObject, loadJson } from './util.ts';

export const HELD_WARN_DAYS = 14; // held back this long: doctor warns, someone should look at the failing check

export interface Held {
  name: string; // kind:name, e.g. npm:zod, bun:bun, valkey:valkey
  version: string;
  check: string;
  at: number; // ms
}

export interface Dependencies {
  checked_at: number | null; // ms of the last run; null before the first
  upgraded: number;
  held: Held[];
}

export function dir(cfg: Cluster): string {
  return join(cfg.data, 'state', 'deps');
}

export function held(cfg: Cluster): Held[] {
  const got = loadJson(join(dir(cfg), 'held.json'));
  if (!isObject(got)) return [];
  const out: Held[] = [];
  for (const [name, h] of Object.entries(got)) {
    if (!isObject(h)) continue;
    out.push({
      name,
      version: typeof h['version'] === 'string' ? h['version'] : '',
      check: typeof h['check'] === 'string' ? h['check'] : '',
      at: typeof h['at'] === 'number' ? h['at'] : 0,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function read(cfg: Cluster): Dependencies {
  const status = loadJson(join(dir(cfg), 'status.json'));
  const at = isObject(status) && typeof status['at'] === 'number' ? status['at'] : null;
  const upgraded = isObject(status) && Array.isArray(status['upgraded']) ? status['upgraded'].length : 0;
  return { checked_at: at, upgraded, held: held(cfg) };
}

// The package's own name for a held entry: npm:zod -> zod.
export function shortName(name: string): string {
  return name.includes(':') ? name.slice(name.indexOf(':') + 1) : name;
}

function day(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// "up to date", "3 upgraded on 2026-12-01", "held: zod@4.7.0 (bun test)", or both; "not checked yet" before a run.
export function line(d: Dependencies): string {
  if (d.checked_at === null && !d.held.length) return 'not checked yet';
  const parts: string[] = [];
  if (d.upgraded && d.checked_at !== null) parts.push(`${d.upgraded} upgraded on ${day(d.checked_at)}`);
  if (d.held.length) {
    parts.push(`held: ${d.held.map((h) => `${shortName(h.name)}@${h.version} (${h.check})`).join(', ')}`);
  }
  return parts.join('; ') || 'up to date';
}
