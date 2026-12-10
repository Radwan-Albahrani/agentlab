// This install's dependency versions taken into a release: the launcher (cli/agentctl) runs this file on the release it
// builds, before installing it. The image and build pins (versions.json) and Bun are the install's own state
// (<data>/state/deps/pins.json): a pull brings code, never other versions of them. Only the dependency upgrades move
// them (apps/backend/src/features/deps, which takes versions at least 7 days old and keeps what passes as the accepted overlay
// in <data>/state/deps/overlay). So a release's pins are the commit's list of pins (one it adds starts at the commit's
// version, one it drops goes), each at the install's version, the accepted overlay over those; Bun never below the
// commit's, which the code needs. Packages follow the commit's bun.lock (code and lock go together), the overlay's
// manifests and lock only when it was made against that very lock; else they are left out and the deps job runs again.
// The pins then roll out through the health-checked deploy (rollout.ts), which holds what fails. The commit's own
// dependency files are kept in the release's BASE folder, so the next deps run accepts everything it differs from them.
// Node modules only: it runs before the release has its packages.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { manifests } from './manifests.ts';

// The commit's own dependency files in a release built with an overlay (apps/backend/src/features/deps' accept() reads them).
export const BASE = '.deps-base';
// This install's pins, beside the overlay folder: written each time the launcher builds a release.
export const PINS = 'pins.json';

export interface Overlay {
  baseLock: string; // sha256 of the commit's bun.lock it was made against, as upgrade.ts's accept() hashes it
  npm: Record<string, string>;
  bun: string | null;
  images: Record<string, string>;
  builds: Record<string, string>;
}

export interface Pins {
  images: Record<string, string>;
  builds: Record<string, string>;
  bun: string;
}

export type Reader = (rel: string) => string | undefined;

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

// The line for packages left out because the overlay was made against another bun.lock.
export function stale(npm: Record<string, string>): string {
  const names = Object.entries(npm)
    .map(([name, to]) => `${name} ${to}`)
    .join(', ');
  return (
    `deps: main's bun.lock moved on since the upgrades were accepted: the package upgrades (${names}) are skipped ` +
    'and the next deps run makes them again; the image, build and Bun pins still apply'
  );
}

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

export const pinsPath = (dir: string): string => join(dirname(dir), PINS);

export function readPins(path: string): Pins | null {
  if (!existsSync(path)) return null;
  const got = JSON.parse(readFileSync(path, 'utf8')) as Partial<Pins>;
  return { images: got.images ?? {}, builds: got.builds ?? {}, bun: got.bun ?? '' };
}

// The pins of a tree (versions.json and .bun-version), or null when it has none.
export function pinsOf(file: Reader): Pins | null {
  const text = file('versions.json');
  if (text === undefined) return null;
  const v = JSON.parse(text) as Partial<Pins>;
  return { images: v.images ?? {}, builds: v.builds ?? {}, bun: (file('.bun-version') ?? '').trim() };
}

export const reader =
  (root: string): Reader =>
  (rel) =>
    existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : undefined;

// An image reference's or a build pin's version: traefik:v3.8.0 -> v3.8.0, 0.4.2@sha256:... -> 0.4.2.
export function short(version: string): string {
  const named = version.split('@')[0] ?? version;
  return named.includes(':') ? named.slice(named.lastIndexOf(':') + 1) : named;
}

// a >= b for x.y.z versions.
function atLeast(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map((n) => Number.parseInt(n, 10) || 0));
  for (let i = 0; i < 3; i++) if ((x?.[i] ?? 0) !== (y?.[i] ?? 0)) return (x?.[i] ?? 0) > (y?.[i] ?? 0);
  return true;
}

// The install's pins for a commit: the commit names which pins there are, the install's versions win, the accepted
// overlay over them; Bun never below the commit's.
export function settle(commit: Pins, local: Pins | null, overlay: Overlay | null): Pins {
  const pick = (kind: 'images' | 'builds'): Record<string, string> =>
    Object.fromEntries(
      Object.entries(commit[kind]).map(([name, v]) => [name, overlay?.[kind][name] ?? local?.[kind][name] ?? v]),
    );
  const bun = overlay?.bun ?? (local?.bun || commit.bun);
  return { images: pick('images'), builds: pick('builds'), bun: atLeast(bun, commit.bun) ? bun : commit.bun };
}

// What a release whose bun.lock is `lock` takes of the overlay: all of it when it was made against that lock, else
// all but the packages (their manifests and lock were made against another lock), which are `skipped`.
export function fit(overlay: Overlay, lock: string | Uint8Array): { take: Overlay; skipped: Record<string, string> } {
  if (overlay.baseLock === lockHash(lock)) return { take: overlay, skipped: {} };
  return { take: { ...overlay, npm: {} }, skipped: overlay.npm };
}

// "deps: <name> <from> -> <to>" for each pin, Bun and package that differs from what the install ran before.
export function changes(was: Pins, now: Pins, npm: Record<string, string>, before: Reader, dir: string): string[] {
  const lines: string[] = [];
  const line = (name: string, from: string | undefined, to: string): void => {
    if (from !== to) lines.push(`deps: ${name} ${from === undefined ? '(new)' : short(from)} -> ${short(to)}`);
  };
  for (const [name, to] of Object.entries(now.images)) line(name, was.images[name], to);
  for (const [name, to] of Object.entries(now.builds)) line(name, was.builds[name], to);
  if (was.bun) line('bun', was.bun, now.bun);
  for (const [name, to] of Object.entries(npm)) {
    let from: string | undefined;
    for (const rel of manifests(dir)) {
      const got = before(rel);
      const m = (got ? JSON.parse(got) : {}) as Manifest;
      from ??= m.dependencies?.[name] ?? m.devDependencies?.[name];
    }
    line(name, from, to);
  }
  return lines;
}

export interface Settled {
  pins: Pins | null; // null: the commit has no versions.json
  take: Overlay | null; // what of the overlay goes in
  lines: string[];
}

// What a release of the commit `commit` reads gets: `before` reads the release the install runs now (none: the
// commit's own), and seeds the install's pins when it has none yet.
export function plan(commit: Reader, dir: string, before: Reader | null = null): Settled {
  const own = pinsOf(commit);
  const local = readPins(pinsPath(dir)) ?? (before ? pinsOf(before) : null);
  const got = read(dir);
  const { take, skipped } = got ? fit(got, commit('bun.lock') ?? '') : { take: null, skipped: {} };
  if (!own) return { pins: null, take, lines: [] };
  const pins = settle(own, local, take);
  const was = (before ? pinsOf(before) : null) ?? local ?? own;
  const lines = [
    ...(Object.keys(skipped).length ? [stale(skipped)] : []),
    ...changes(was, pins, take?.npm ?? {}, before ?? commit, dir),
  ];
  return { pins, take, lines };
}

// The packages the overlay's upgrades left out of `release` (built with it), from the lock kept in its BASE.
export function skippedIn(release: string, dir: string): Record<string, string> {
  const overlay = read(dir);
  const lock = join(release, BASE, 'bun.lock');
  if (!overlay || !existsSync(lock)) return {};
  return fit(overlay, readFileSync(lock)).skipped;
}

// What was said about packages left out, kept beside the overlay: the same leaving-out is said once, and the deps job
// is asked once to make them again, not on every deploy that follows (each would say it again, and a job that restarts
// with every deploy never finishes).
export const STALE = 'stale.json';
const STALE_LINE = "deps: main's bun.lock moved on";
type Said = 'reported' | 'asked';

const stalePath = (dir: string): string => join(dirname(dir), STALE);

function saidAbout(dir: string, key: string): Record<Said, boolean> {
  try {
    const got = JSON.parse(readFileSync(stalePath(dir), 'utf8')) as { key?: string } & Partial<Record<Said, boolean>>;
    if (got.key === key) return { reported: got.reported === true, asked: got.asked === true };
  } catch {
    // none yet, or one that can't be read: nothing was said
  }
  return { reported: false, asked: false };
}

// A key for what the overlay leaves out of a release with bun.lock `lock`: the packages and both locks; null when it
// leaves nothing out.
export function staleKey(dir: string, lock: string | Uint8Array): string | null {
  const got = read(dir);
  const { skipped } = got ? fit(got, lock) : { skipped: {} };
  if (!got || !Object.keys(skipped).length) return null;
  return lockHash(JSON.stringify([got.baseLock, lockHash(lock), skipped]));
}

export function staleKeyIn(release: string, dir: string): string | null {
  const lock = join(release, BASE, 'bun.lock');
  return existsSync(lock) ? staleKey(dir, readFileSync(lock)) : null;
}

export function said(dir: string, key: string, what: Said): boolean {
  return saidAbout(dir, key)[what];
}

export function say(dir: string, key: string, what: Said): void {
  mkdirSync(dirname(stalePath(dir)), { recursive: true });
  writeFileSync(stalePath(dir), `${JSON.stringify({ key, ...saidAbout(dir, key), [what]: true })}\n`);
}

export interface ApplyOptions {
  before?: string; // the release the install runs now
  record?: boolean; // keep the pins as this install's (the launcher; the deps job's trial base does not)
}

// The install's pins and the overlay in `dir` written into the release tree `release`: the lines of what changed
// for the install (the stale line first when the packages were left out).
export function apply(release: string, dir: string, opts: ApplyOptions = {}): string[] {
  const file = reader(release);
  const { pins, take, lines } = plan(file, dir, opts.before && existsSync(opts.before) ? reader(opts.before) : null);
  if (!pins) return lines;
  const stale = opts.record ? staleKey(dir, file('bun.lock') ?? '') : null; // before the overlay's own lock is copied in
  const own = pinsOf(file);
  const versionsChanged =
    JSON.stringify({ images: pins.images, builds: pins.builds }) !==
    JSON.stringify({ images: own?.images, builds: own?.builds });
  const bunChanged = pins.bun !== own?.bun;
  const npmChanged = Object.keys(take?.npm ?? {}).length > 0;
  if (versionsChanged || bunChanged || npmChanged || take) {
    for (const rel of [...manifests(release), 'bun.lock', '.bun-version', 'versions.json']) {
      if (!existsSync(join(release, rel))) continue;
      mkdirSync(dirname(join(release, BASE, rel)), { recursive: true });
      cpSync(join(release, rel), join(release, BASE, rel));
    }
  }
  if (versionsChanged) {
    const versions = JSON.parse(readFileSync(join(release, 'versions.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(
      join(release, 'versions.json'),
      `${JSON.stringify({ ...versions, images: pins.images, builds: pins.builds }, null, 2)}\n`,
    );
  }
  if (bunChanged) writeFileSync(join(release, '.bun-version'), `${pins.bun}\n`);
  if (npmChanged) for (const rel of [...manifests(dir), 'bun.lock']) cpSync(join(dir, rel), join(release, rel));
  if (opts.record) {
    const path = pinsPath(dir);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(pins, null, 2)}\n`); // under the launcher's release lock
    if (stale && said(dir, stale, 'reported')) return lines.filter((l) => !l.startsWith(STALE_LINE));
    if (stale) say(dir, stale, 'reported');
  }
  return lines;
}

// bun overlay.ts <release tree> <overlay folder> [--record] [--before <release the install runs now>]
if (import.meta.main) {
  const args = process.argv.slice(2);
  const [release, dir] = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--before');
  if (!release || !dir) {
    process.stderr.write('usage: bun overlay.ts <release> <overlay> [--record] [--before <release>]\n');
    process.exit(2);
  }
  const at = args.indexOf('--before');
  const before = at >= 0 ? args[at + 1] : undefined;
  const opts: ApplyOptions = { record: args.includes('--record'), ...(before ? { before } : {}) };
  for (const l of apply(release, dir, opts)) process.stderr.write(`agentctl: ${l}\n`);
}
