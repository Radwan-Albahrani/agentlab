// What the host's dependency upgrades (the deps-upgrade job, apps/backend/src/features/deps) left in <data>/state/deps, for status and
// doctor: the last run's outcome and the packages held back at a version that failed a check.
import { join } from 'node:path';
import { liveHolds } from '@agentlab/platform/releases/held';
import type { Cluster } from '@/utils/config.ts';
import { pins } from '@/features/stacks/index.ts';
import { isObject, loadJson, REPO } from '@/utils/util.ts';

export const HELD_WARN_DAYS = 14; // held back this long: doctor warns, someone should look at the failing check

export interface Held {
  name: string; // kind:name, e.g. npm:zod, bun:bun, image:filebrowser, build:node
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

// held.json: upgrades that failed the dependency job's checks, while this release has not reached that version;
// rolled-back.json: updates that broke a service once deployed and were rolled back (rollout.ts), each holding only
// while its pin still names that version.
export function held(cfg: Cluster, root = REPO): Held[] {
  const out: Held[] = [];
  const pinned: Record<string, string> = {};
  const v = pins.versions(root);
  for (const n of pins.IMAGES) pinned[`image:${n}`] = v.images[n];
  for (const n of pins.BUILDS) pinned[`build:${n}`] = v.builds[n];
  for (const [name, h] of Object.entries(liveHolds(loadJson(join(dir(cfg), 'held.json')), root))) {
    out.push({ name, version: h.version, check: h.check, at: h.at });
  }
  const rolled = loadJson(join(dir(cfg), 'rolled-back.json'));
  if (isObject(rolled)) {
    for (const [name, h] of Object.entries(rolled)) {
      if (!isObject(h)) continue;
      const version = typeof h['version'] === 'string' ? h['version'] : '';
      if (pinned[name] !== version) continue; // a newer pin replaced it
      out.push({
        name,
        version,
        check: typeof h['check'] === 'string' ? h['check'] : '',
        at: typeof h['at'] === 'number' ? h['at'] : 0,
      });
    }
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

// An image's tag for a held image reference (gtstef/filebrowser:2.1.0-stable@sha256:... -> 2.1.0-stable).
export function shortVersion(version: string): string {
  const named = version.split('@')[0] ?? version;
  return named.includes(':') ? named.slice(named.lastIndexOf(':') + 1) : named;
}

function day(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// "up to date (tested on this machine)", "3 upgraded on 2026-12-01 (tested on this machine)", "held: zod@4.7.0
// (test)", or both; "not checked yet" before a run.
export function line(d: Dependencies): string {
  if (d.checked_at === null && !d.held.length) return 'not checked yet';
  const tested = d.checked_at === null ? '' : ' (tested on this machine)';
  const parts: string[] = [];
  if (d.upgraded && d.checked_at !== null) parts.push(`${d.upgraded} upgraded on ${day(d.checked_at)}${tested}`);
  if (d.held.length) {
    parts.push(`held: ${d.held.map((h) => `${shortName(h.name)}@${shortVersion(h.version)} (${h.check})`).join(', ')}`);
  }
  return parts.join('; ') || `up to date${tested}`;
}
