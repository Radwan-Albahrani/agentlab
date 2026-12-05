// The dependency upgrades' accepted overlay (apps/host deps-upgrade, <data>/state/deps/overlay) taken into a release:
// the launcher (cli/agentctl) runs this file on the release it builds, before installing it, when the overlay was made
// against that release's own bun.lock. Its image and build pins are merged into versions.json key by key (the
// overlay's versions.json is from the base it was made on), Bun into .bun-version, and the manifests and lock only
// when packages moved. The pins then roll out through the health-checked deploy (rollout.ts), which holds what fails.
// Node modules only: it runs before the release has its packages.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Overlay {
  baseLock: string; // sha256 of the bun.lock it was made against, as upgrade.ts's accept() hashes it
  npm: Record<string, string>;
  bun: string | null;
  images: Record<string, string>;
  builds: Record<string, string>;
}

interface Versions {
  images: Record<string, string>;
  builds: Record<string, string>;
}

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export const STALE =
  'deps: the accepted upgrades were made against another bun.lock (main moved on): skipped, the next deps run makes them again';

export function lockHash(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function read(dir: string): Overlay | null {
  const path = join(dir, 'overlay.json');
  if (!existsSync(path)) return null;
  const got = JSON.parse(readFileSync(path, 'utf8')) as Partial<Overlay>;
  return {
    baseLock: got.baseLock ?? '',
    npm: got.npm ?? {},
    bun: got.bun ?? null,
    images: got.images ?? {},
    builds: got.builds ?? {},
  };
}

// The workspace's manifests in a tree, relative to it.
function manifests(root: string): string[] {
  const out = ['package.json'];
  for (const top of ['packages', 'apps']) {
    const names = existsSync(join(root, top)) ? readdirSync(join(root, top)).sort() : [];
    for (const n of names) if (existsSync(join(root, top, n, 'package.json'))) out.push(`${top}/${n}/package.json`);
  }
  return out;
}

// An image reference's or a build pin's version: traefik:v3.8.0 -> v3.8.0, 0.4.2@sha256:... -> 0.4.2.
export function short(version: string): string {
  const named = version.split('@')[0] ?? version;
  return named.includes(':') ? named.slice(named.lastIndexOf(':') + 1) : named;
}

// "deps: <name> <from> -> <to>" for each pin, Bun and package the overlay moves; `base` reads a file of the release
// it goes onto (undefined when it has none).
export function changes(overlay: Overlay, base: (rel: string) => string | undefined, dir: string): string[] {
  const lines: string[] = [];
  const line = (name: string, from: string | undefined, to: string): void => {
    if (from !== to) lines.push(`deps: ${name} ${from === undefined ? '(new)' : short(from)} -> ${short(to)}`);
  };
  const text = base('versions.json');
  const pins = (text ? JSON.parse(text) : {}) as Partial<Versions>;
  for (const [name, to] of Object.entries(overlay.images)) line(name, pins.images?.[name], to);
  for (const [name, to] of Object.entries(overlay.builds)) line(name, pins.builds?.[name], to);
  if (overlay.bun) line('bun', base('.bun-version')?.trim(), overlay.bun);
  for (const [name, to] of Object.entries(overlay.npm)) {
    let from: string | undefined;
    for (const rel of manifests(dir)) {
      const got = base(rel);
      const m = (got ? JSON.parse(got) : {}) as Manifest;
      from ??= m.dependencies?.[name] ?? m.devDependencies?.[name];
    }
    line(name, from, to);
  }
  return lines;
}

// The overlay in `dir` written into the release tree `release`: the lines it applied, or STALE (and nothing written)
// when it was made against another bun.lock.
export function apply(release: string, dir: string): string[] {
  const overlay = read(dir);
  if (!overlay) return [];
  if (overlay.baseLock !== lockHash(readFileSync(join(release, 'bun.lock')))) return [STALE];
  const base = (rel: string): string | undefined =>
    existsSync(join(release, rel)) ? readFileSync(join(release, rel), 'utf8') : undefined;
  const lines = changes(overlay, base, dir);
  const versionsPath = join(release, 'versions.json');
  if (Object.keys(overlay.images).length || Object.keys(overlay.builds).length) {
    const pins = JSON.parse(readFileSync(versionsPath, 'utf8')) as Versions;
    Object.assign(pins.images, overlay.images);
    Object.assign(pins.builds, overlay.builds);
    writeFileSync(versionsPath, `${JSON.stringify(pins, null, 2)}\n`);
  }
  if (overlay.bun) writeFileSync(join(release, '.bun-version'), `${overlay.bun}\n`);
  if (Object.keys(overlay.npm).length) {
    for (const rel of [...manifests(dir), 'bun.lock']) cpSync(join(dir, rel), join(release, rel));
  }
  return lines;
}

// bun overlay.ts <release tree> <overlay folder>
if (import.meta.main) {
  const [release, dir] = process.argv.slice(2);
  if (!release || !dir) {
    process.stderr.write('usage: bun overlay.ts <release> <overlay>\n');
    process.exit(2);
  }
  for (const l of apply(release, dir)) process.stderr.write(`agentctl: ${l}\n`);
}
