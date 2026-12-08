// The dependency upgrades' accepted overlay taken into a release (overlay.ts, run by the launcher), and what
// `agentctl update --dry-run` says it would take.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '#agentctl/src/utils/config.ts';
import * as overlay from '#agentctl/src/features/updates/utils/overlay.ts';
import * as update from '#agentctl/src/commands/update.ts';
import { BASE, quiet, REPO, resolve, tempDir } from '../../support/helpers.ts';

// the dry run reads HEAD's files from git: a copy outside a checkout (the deps check's scratch) has none
const IN_GIT = Bun.spawnSync(['git', '-C', REPO, 'rev-parse', 'HEAD']).exitCode === 0;
let dir = '';
let done: () => void = () => undefined;
let release = '';
let over = '';

const PINS = {
  images: { traefik: 'traefik:v3.3.4', valkey: 'valkey/valkey:9.2.0-alpine', bark: 'finab/bark-server:v2.3.9' },
  builds: { git: '2.50.1', ttyd: '1.7.7' },
};
const LOCK = '{"lockfileVersion": 1}\n';

function write(root: string, rel: string, text: string): void {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), text);
}

function tree(root: string, pins: unknown, zod: string, lock: string): void {
  write(root, 'versions.json', `${JSON.stringify(pins, null, 2)}\n`);
  write(root, '.bun-version', '1.4.5\n');
  write(root, 'bun.lock', lock);
  write(root, 'package.json', '{"name": "agentlab", "private": true, "workspaces": ["packages/*", "apps/*"]}\n');
  write(root, 'apps/host/package.json', `{"dependencies": {"zod": "${zod}"}}\n`);
}

function accepted(fields: Partial<overlay.Overlay>, baseLock = overlay.lockHash(LOCK)): void {
  write(
    over,
    'overlay.json',
    JSON.stringify({ at: 1, baseLock, npm: {}, bun: null, images: {}, builds: {}, ...fields }),
  );
}

beforeEach(() => {
  [dir, done] = tempDir();
  release = join(dir, 'release');
  over = join(dir, 'state', 'deps', 'overlay');
  tree(release, PINS, '4.6.7', LOCK);
  // the overlay's own versions.json is from an older base: none of it may leak in but the keys overlay.json lists
  tree(over, { images: { ...PINS.images, valkey: 'valkey/valkey:8.0.0' }, builds: PINS.builds }, '4.6.7', LOCK);
  quiet();
});
afterEach(() => {
  done();
});

interface Versions {
  images: Record<string, string>;
  builds: Record<string, string>;
}
const versions = (): Versions => JSON.parse(readFileSync(join(release, 'versions.json'), 'utf8')) as Versions;

test('applied when made against the release bun.lock: the listed pins merged, one line each', () => {
  accepted({ images: { traefik: 'traefik:v3.8.0' }, builds: { git: '2.56.1' }, bun: '1.4.6' });
  expect(overlay.apply(release, over)).toEqual([
    'deps: traefik v3.3.4 -> v3.8.0',
    'deps: git 2.50.1 -> 2.56.1',
    'deps: bun 1.4.5 -> 1.4.6',
  ]);
  expect(versions()).toEqual({
    images: { ...PINS.images, traefik: 'traefik:v3.8.0' },
    builds: { ...PINS.builds, git: '2.56.1' },
  });
  expect(readFileSync(join(release, '.bun-version'), 'utf8')).toBe('1.4.6\n');
});

test('the manifests and lock come along only when packages moved', () => {
  write(over, 'apps/host/package.json', '{"dependencies": {"zod": "4.7.0"}}\n');
  write(over, 'bun.lock', '{"lockfileVersion": 1, "zod": "4.7.0"}\n');
  accepted({ images: { traefik: 'traefik:v3.8.0' } });
  overlay.apply(release, over);
  expect(readFileSync(join(release, 'apps/host/package.json'), 'utf8')).toContain('4.6.7');
  expect(readFileSync(join(release, 'bun.lock'), 'utf8')).toBe(LOCK);

  tree(release, PINS, '4.6.7', LOCK);
  accepted({ npm: { zod: '4.7.0' } });
  expect(overlay.apply(release, over)).toEqual(['deps: zod 4.6.7 -> 4.7.0']);
  expect(readFileSync(join(release, 'apps/host/package.json'), 'utf8')).toContain('4.7.0');
  expect(readFileSync(join(release, 'bun.lock'), 'utf8')).toContain('"zod": "4.7.0"');
});

test('made against another bun.lock: the pins and Bun still apply, the packages are left out and named', () => {
  write(over, 'apps/host/package.json', '{"dependencies": {"zod": "4.7.0"}}\n');
  write(over, 'bun.lock', '{"lockfileVersion": 1, "zod": "4.7.0"}\n');
  accepted(
    { npm: { zod: '4.7.0' }, images: { traefik: 'traefik:v3.8.0' }, builds: { git: '2.56.1' }, bun: '1.4.6' },
    overlay.lockHash('an older lock'),
  );
  expect(overlay.apply(release, over)).toEqual([
    overlay.stale({ zod: '4.7.0' }),
    'deps: traefik v3.3.4 -> v3.8.0',
    'deps: git 2.50.1 -> 2.56.1',
    'deps: bun 1.4.5 -> 1.4.6',
  ]);
  expect(overlay.stale({ zod: '4.7.0' })).toContain('(zod 4.7.0) are skipped');
  expect(versions()).toEqual({
    images: { ...PINS.images, traefik: 'traefik:v3.8.0' },
    builds: { ...PINS.builds, git: '2.56.1' },
  });
  expect(readFileSync(join(release, '.bun-version'), 'utf8')).toBe('1.4.6\n');
  expect(readFileSync(join(release, 'apps/host/package.json'), 'utf8')).toContain('4.6.7');
  expect(readFileSync(join(release, 'bun.lock'), 'utf8')).toBe(LOCK);
  expect(overlay.skippedIn(release, over)).toEqual({ zod: '4.7.0' });
});

test('the commit’s own dependency files are kept in the release, before the overlay goes on', () => {
  accepted({ npm: { zod: '4.7.0' }, images: { traefik: 'traefik:v3.8.0' }, bun: '1.4.6' });
  write(over, 'apps/host/package.json', '{"dependencies": {"zod": "4.7.0"}}\n');
  write(over, 'bun.lock', '{"lockfileVersion": 1, "zod": "4.7.0"}\n');
  overlay.apply(release, over);
  const kept = join(release, overlay.BASE);
  expect(JSON.parse(readFileSync(join(kept, 'versions.json'), 'utf8'))).toEqual(PINS);
  expect(readFileSync(join(kept, '.bun-version'), 'utf8')).toBe('1.4.5\n');
  expect(readFileSync(join(kept, 'bun.lock'), 'utf8')).toBe(LOCK);
  expect(readFileSync(join(kept, 'apps/host/package.json'), 'utf8')).toContain('4.6.7');
  expect(readFileSync(join(release, 'apps/host/package.json'), 'utf8')).toContain('4.7.0');
  expect(overlay.skippedIn(release, over)).toEqual({}); // made against this lock: nothing left out
});

test('packages left out of the release: the watcher is asked to run the deps job now, and nothing fails without it', async () => {
  const cfg: Cluster = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${dir}"`));
  mkdirSync(join(dir, 'hub'), { recursive: true });
  const asked: unknown[] = [];
  const server = Bun.serve({
    unix: update.hostSocket(cfg),
    fetch: async (req) => {
      asked.push([new URL(req.url).pathname, await req.json()]);
      return Response.json({ queue: 'host', id: '1' });
    },
  });
  try {
    await update.depsAgain(cfg, release); // no overlay applied: nothing to ask
    expect(asked).toEqual([]);
    accepted({ npm: { zod: '4.7.0' }, images: { traefik: 'traefik:v3.8.0' } }, overlay.lockHash('an older lock'));
    overlay.apply(release, over);
    await update.depsAgain(cfg, release);
    expect(asked).toEqual([['/api/host/schedules/run', { name: 'deps-upgrade' }]]);
  } finally {
    await server.stop(true);
  }
  await update.depsAgain(cfg, release); // the watcher is down: a warning, never a failure
  expect(asked).toHaveLength(1);
});

test('no overlay: nothing to take', () => {
  expect(overlay.apply(release, join(dir, 'none'))).toEqual([]);
  expect(versions()).toEqual(PINS);
});

test.skipIf(!IN_GIT)('update --dry-run says what the release for HEAD would take and writes nothing', () => {
  const cfg: Cluster = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${dir}"`));
  const head = (rel: string): string => Bun.spawnSync(['git', '-C', REPO, 'show', `HEAD:${rel}`]).stdout.toString();
  const pins = JSON.parse(head('versions.json')) as typeof PINS;
  const snapshot = (): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
  accepted({ images: { traefik: 'traefik:v9.9.9' }, builds: { git: '9.9.9' } }, overlay.lockHash(head('bun.lock')));
  const before = snapshot();
  expect(update.preview(cfg, join(dir, 'no-release')).deps).toEqual([
    `deps: traefik ${overlay.short(pins.images.traefik)} -> v9.9.9`,
    `deps: git ${pins.builds.git} -> 9.9.9`,
  ]);
  expect(snapshot()).toEqual(before);

  accepted({ npm: { zod: '9.9.9' }, images: { traefik: 'traefik:v9.9.9' } }, overlay.lockHash('an older lock'));
  expect(update.preview(cfg, join(dir, 'no-release')).deps).toEqual([
    overlay.stale({ zod: '9.9.9' }),
    `deps: traefik ${overlay.short(pins.images.traefik)} -> v9.9.9`,
  ]);
  expect(snapshot()).toEqual(before);
});

// This install's own pins (state/deps/pins.json): a pull brings code, never other versions.
const pinsFile = (): string => join(dir, 'state', 'deps', overlay.PINS);
const NEWER = {
  images: { ...PINS.images, traefik: 'traefik:v3.8.0', bark: 'finab/bark-server:v2.4.0' },
  builds: { ...PINS.builds, git: '2.56.1' },
};

test("a commit with newer pins changes none of the install's: the release keeps them and says nothing", () => {
  write(dir, 'state/deps/pins.json', JSON.stringify({ ...PINS, bun: '1.4.5' }));
  tree(release, NEWER, '4.6.7', LOCK);
  expect(overlay.apply(release, over, { record: true })).toEqual([]);
  expect(versions()).toEqual(PINS);
  // the commit's own files are kept for the deps job, which accepts all the install differs from them by
  expect(JSON.parse(readFileSync(join(release, overlay.BASE, 'versions.json'), 'utf8'))).toEqual(NEWER);
});

test('the first build seeds the pins from the release the install runs now, and keeps them', () => {
  const before = join(dir, 'before');
  tree(before, PINS, '4.6.7', LOCK);
  tree(release, NEWER, '4.6.7', LOCK);
  expect(overlay.apply(release, over, { record: true, before })).toEqual([]);
  expect(versions()).toEqual(PINS);
  expect(overlay.readPins(pinsFile())).toEqual({ ...PINS, bun: '1.4.5' });
  // the next commit, with no release to compare with: still the install's
  tree(release, NEWER, '4.6.7', LOCK);
  overlay.apply(release, over, { record: true });
  expect(versions()).toEqual(PINS);
});

test('the accepted upgrades go over the install’s pins; the lines compare with what it ran, so a re-applied overlay is quiet', () => {
  write(dir, 'state/deps/pins.json', JSON.stringify({ ...PINS, bun: '1.4.5' }));
  accepted({ images: { traefik: 'traefik:v3.8.0' } });
  const before = join(dir, 'before');
  tree(before, PINS, '4.6.7', LOCK);
  expect(overlay.apply(release, over, { record: true, before })).toEqual(['deps: traefik v3.3.4 -> v3.8.0']);
  expect(versions().images.traefik).toBe('traefik:v3.8.0');
  // the next pull: that release is what runs now, so nothing changes and nothing is printed
  tree(before, versions(), '4.6.7', LOCK);
  tree(release, PINS, '4.6.7', LOCK);
  expect(overlay.apply(release, over, { record: true, before })).toEqual([]);
  expect(versions().images.traefik).toBe('traefik:v3.8.0');
});

test('a pin the commit adds starts at its version, one it drops goes, and Bun never falls below the commit’s', () => {
  write(dir, 'state/deps/pins.json', JSON.stringify({ ...PINS, bun: '1.4.4' }));
  const added = { images: { ...PINS.images, gowa: 'gowa:v1.0.0' }, builds: { git: '2.50.1' } };
  tree(release, added, '4.6.7', LOCK);
  expect(overlay.apply(release, over, { record: true })).toEqual([
    'deps: gowa (new) -> v1.0.0',
    'deps: bun 1.4.4 -> 1.4.5',
  ]);
  expect(versions()).toEqual(added);
  expect(readFileSync(join(release, '.bun-version'), 'utf8')).toBe('1.4.5\n');
  expect(overlay.readPins(pinsFile())).toEqual({ ...added, bun: '1.4.5' });
});

test('the deps job’s trial base takes the install’s pins but never records them', () => {
  write(dir, 'state/deps/pins.json', JSON.stringify({ ...PINS, bun: '1.4.5' }));
  tree(release, { ...NEWER, images: { ...NEWER.images, gowa: 'gowa:v1.0.0' } }, '4.6.7', LOCK);
  overlay.apply(release, over);
  expect(versions()).toEqual({ ...PINS, images: { ...PINS.images, gowa: 'gowa:v1.0.0' } });
  expect(overlay.readPins(pinsFile())).toEqual({ ...PINS, bun: '1.4.5' });
});
