// The dependency job's holds (<data>/state/deps/held.json) and when one still counts. The job, the host API behind
// the hub's card and agentctl's status all read them through liveHolds, so a hold is gone everywhere the moment the
// tree it is judged against already has that version: main took it another way, or a newer one replaced it.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { parseImage } from './index.ts';

// Raised when the checks themselves change, so what only the old checks held back is tried again (2: the sandbox could
// not reach the scratch copy; 3: CI decides; 4: a red base no longer holds anything; 5: runs start from main, CI runs
// only what a change affects and a red job is attributed before anything is held).
export const CHECKS = 5;

export const DepsHold = z.object({
  version: z.string(),
  check: z.string(), // which check failed: download, install, typecheck, ci
  log: z.string().default(''), // its last lines (for ci: why it is the upgrade's, the run, the failed job and its errors)
  at: z.number(), // epoch ms
  checks: z.number().default(0), // the CHECKS it failed
  main: z.string().optional(), // the commit of main it failed on: a newer one (a fix may be in it) tries it again
  url: z.string().optional(), // the CI run that failed it
});
export type DepsHold = z.infer<typeof DepsHold>;

// The workspace's manifests, relative to its root.
export function manifests(root: string): string[] {
  const out = ['package.json'];
  for (const top of ['packages', 'apps']) {
    let names: string[] = [];
    try {
      names = readdirSync(join(root, top)).sort();
    } catch {
      continue;
    }
    for (const n of names) if (existsSync(join(root, top, n, 'package.json'))) out.push(`${top}/${n}/package.json`);
  }
  return out;
}

export type Manifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
} & Record<string, unknown>;

export function readManifest(path: string): Manifest {
  return JSON.parse(readFileSync(path, 'utf8')) as Manifest;
}

const EXACT = /^\d+\.\d+\.\d+(-[\w.]+)?$/;

// {package: the version it is pinned at} across the workspace (the highest, if two manifests differ); workspace links
// and ranges are not ours to move.
export function pinned(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of manifests(root)) {
    const m = readManifest(join(root, rel));
    for (const [name, version] of Object.entries({ ...m.dependencies, ...m.devDependencies })) {
      if (!EXACT.test(version)) continue;
      const known = out.get(name);
      if (known === undefined || Bun.semver.order(version, known) > 0) out.set(name, version);
    }
  }
  return out;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

// Every pin in a tree by its hold key (npm:zod, bun:bun, image:bark, build:git); empty when the tree is missing.
export function pinsAt(root: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(join(root, 'package.json'))) return out;
  for (const [name, version] of pinned(root)) out.set(`npm:${name}`, version);
  try {
    out.set('bun:bun', readFileSync(join(root, '.bun-version'), 'utf8').trim());
  } catch {
    // a tree without a Bun pin holds no Bun upgrade
  }
  const versions = z
    .object({
      images: z.record(z.string(), z.string()).default({}),
      builds: z.record(z.string(), z.string()).default({}),
    })
    .safeParse(readJson(join(root, 'versions.json')) ?? {});
  if (versions.success) {
    for (const [name, ref] of Object.entries(versions.data.images)) out.set(`image:${name}`, ref);
    for (const [name, version] of Object.entries(versions.data.builds)) out.set(`build:${name}`, version);
  }
  return out;
}

// A semver from a version or an image tag (v2.4.0, 2.1.0-stable, 9.2.1-alpine), else null.
function semverOf(version: string, image: boolean): string | null {
  const raw = image ? parseImage(version).tag : version;
  const bare = raw.replace(/^v/, '');
  const core = /^(\d+\.\d+\.\d+)(-.+)?$/.exec(bare);
  if (!core?.[1]) return null;
  return image ? core[1] : bare;
}

// True when `pin` already is `held`, or is newer: there is nothing left to hold back.
export function reached(key: string, pin: string, held: string): boolean {
  const image = key.startsWith('image:');
  if (pin === held) return true;
  if (image) {
    const [p, h] = [parseImage(pin), parseImage(held)];
    if (p.repo === h.repo && p.tag === h.tag) return true; // the same tag, pinned by digest or not
  }
  const a = semverOf(pin, image);
  const b = semverOf(held, image);
  return a !== null && b !== null && Bun.semver.order(a, b) >= 0;
}

// The holds that still count against the tree at `root`: made by these checks, on a version that tree has not reached.
export function liveHolds(raw: unknown, root: string): Record<string, DepsHold> {
  const parsed = z.record(z.string(), DepsHold).safeParse(raw ?? {});
  if (!parsed.success) return {};
  const pins = pinsAt(root);
  return Object.fromEntries(
    Object.entries(parsed.data).filter(([key, h]) => {
      if (h.checks !== CHECKS) return false;
      const pin = pins.get(key);
      return pin === undefined || !reached(key, pin, h.version);
    }),
  );
}
