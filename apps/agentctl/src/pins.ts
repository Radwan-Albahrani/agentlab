// The third-party versions agentlab runs: versions.json at the release's root (the stacks' images, and what the agent
// image is built from), which the host's dependency upgrade moves. An update that broke something is rolled back and
// held (<data>/state/deps/rolled-back.json): while the pin still names the held version, its previous one runs.
import { buildBlamesPins, Holds, parseImage, tail, type Hold } from '@agentlab/releases';
import { join } from 'node:path';
import { z } from 'zod';
import type { Cluster } from './config.ts';
import { loadJson, readText, REPO, writeJson } from './util.ts';

export const IMAGES = ['bark', 'cloudflared', 'filebrowser', 'gowa', 'tinyauth', 'traefik', 'valkey'] as const;
export type PinnedImage = (typeof IMAGES)[number];
export const BUILDS = ['codebase-memory-mcp', 'git', 'node', 'pctx', 'ttyd'] as const;
export type BuildPin = (typeof BUILDS)[number];

const Versions = z.object({
  images: z.object(Object.fromEntries(IMAGES.map((n) => [n, z.string().min(1)])) as Record<PinnedImage, z.ZodString>),
  builds: z.object(Object.fromEntries(BUILDS.map((n) => [n, z.string().min(1)])) as Record<BuildPin, z.ZodString>),
});
export type Versions = z.infer<typeof Versions>;

const seen = new Map<string, Versions>();

export function versions(root = REPO): Versions {
  const known = seen.get(root);
  if (known) return known;
  const text = readText(join(root, 'versions.json'));
  if (text === undefined) throw new Error(`${root}/versions.json is missing`);
  const parsed = Versions.parse(JSON.parse(text));
  seen.set(root, parsed);
  return parsed;
}

export function rolledBackPath(cfg: Cluster): string {
  return join(cfg.data, 'state', 'deps', 'rolled-back.json');
}

function stored(cfg: Cluster): Record<string, Hold> {
  const parsed = Holds.safeParse(loadJson(rolledBackPath(cfg)) ?? {});
  return parsed.success ? parsed.data : {};
}

// A build hold whose log shows no failing step (a cancelled export) never blamed the versions: it holds nothing.
const cancelled = (key: string, hold: Hold): boolean =>
  key.startsWith('build:') && hold.check === 'build' && !buildBlamesPins(hold.log);

export function rolledBack(cfg: Cluster): Record<string, Hold> {
  return Object.fromEntries(Object.entries(stored(cfg)).filter(([key, hold]) => !cancelled(key, hold)));
}

// Hold `version` of `key` (image:<name> or build:<name>) back: `previous` runs while the pin still names it.
export function holdBack(
  cfg: Cluster,
  key: string,
  version: string,
  previous: string,
  check: string,
  log: string,
): void {
  const all = rolledBack(cfg);
  all[key] = { version, previous, check, log: tail(log), at: Date.now() };
  writeJson(rolledBackPath(cfg), all, 2);
}

// Drop the holds a newer pin has replaced (a newer version came out and is tried instead).
export function pruneRolledBack(cfg: Cluster): void {
  const all = stored(cfg);
  const v = versions();
  const pinned = (key: string): string | undefined => {
    const [kind, name] = key.split(':') as [string, string];
    return kind === 'image' ? v.images[name as PinnedImage] : v.builds[name as BuildPin];
  };
  const kept = Object.fromEntries(Object.entries(all).filter(([k, h]) => pinned(k) === h.version && !cancelled(k, h)));
  if (Object.keys(kept).length !== Object.keys(all).length) writeJson(rolledBackPath(cfg), kept, 2);
}

function effective(cfg: Cluster, key: string, pinned: string): string {
  const held = rolledBack(cfg)[key];
  return held?.previous && held.version === pinned ? held.previous : pinned;
}

// The image a stack runs for `name`.
export function image(cfg: Cluster, name: PinnedImage): string {
  return effective(cfg, `image:${name}`, versions().images[name]);
}

// What the agent image is built from.
export function builds(cfg: Cluster): Record<BuildPin, string> {
  const pinned = versions().builds;
  return Object.fromEntries(BUILDS.map((n) => [n, effective(cfg, `build:${n}`, pinned[n])])) as Record<
    BuildPin,
    string
  >;
}

// The agent image's build arguments for those (pctx and codebase-memory-mcp are pinned with their archive's checksum:
// <version>@sha256:<hex>).
export function buildArgs(b: Record<BuildPin, string>): Record<string, string> {
  const [pctx = '', pctxSum = ''] = b.pctx.split('@sha256:');
  const [cbm = '', cbmSum = ''] = b['codebase-memory-mcp'].split('@sha256:');
  return {
    NODE_IMAGE: b.node,
    GIT_VERSION: b.git,
    TTYD_VERSION: b.ttyd,
    PCTX_VERSION: pctx,
    PCTX_SHA256: pctxSum,
    CBM_VERSION: cbm,
    CBM_SHA256: cbmSum,
  };
}

// The code index's version (codebase-memory-mcp's pin without its checksum).
export function codeIndexVersion(b: Record<BuildPin, string>): string {
  return b['codebase-memory-mcp'].split('@sha256:')[0] ?? '';
}

export { names } from '@agentlab/releases';

// Which pinned image an image reference is of (same registry and repository), if any.
export function pinOf(ref: string): PinnedImage | undefined {
  const want = parseImage(ref);
  return IMAGES.find((n) => {
    const got = parseImage(versions().images[n]);
    return got.registry === want.registry && got.repo === want.repo;
  });
}
