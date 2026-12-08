// Caches in a home that only speed things up and come back on demand, trimmed by the cleanup in every agent's home (on
// the host, as root, through open folders: the agent can write there) and in the host agent's. Claude's and Codex's
// transcripts (.claude/projects, .codex/sessions) are not caches: janitor.ts handles them on their own terms.
import { join } from 'node:path';
import { MAX_DEPTH, type SafeFolder } from '@agentlab/platform/files/safe';
import type { CleanupItem } from '@agentlab/core/host';
import { DAY } from './age.ts';
import { open } from './walk.ts';

export const CACHE_DAYS = 14; // an entry untouched this long goes; while the home is past its cap, at once

export interface Cache {
  path: string; // in the home
  // downloads: each entry goes once untouched; versions: every entry but the newest of each kind goes once untouched
  keep: 'downloads' | 'versions';
  unlinked?: boolean; // only entries none of whose files are linked elsewhere too (removing those frees nothing)
  why: string;
}

export const CACHES: readonly Cache[] = [
  {
    path: '.bun/install/cache',
    keep: 'downloads',
    unlinked: true, // its files are hardlinked into node_modules: such an entry is in use, and frees nothing
    why: "bun's downloads no node_modules uses; an install fetches them again",
  },
  { path: '.npm/_cacache', keep: 'downloads', why: "npm's downloads; an install fetches them again" },
  { path: '.cache/pip', keep: 'downloads', why: "pip's downloads and built wheels" },
  { path: '.cache/uv', keep: 'downloads', why: "uv's downloads and built wheels" },
  { path: '.cache/node-gyp', keep: 'downloads', why: 'Node headers, fetched again by the next native build' },
  { path: '.cache/go-build', keep: 'downloads', why: "Go's build cache" },
  { path: '.cache/dotslash', keep: 'downloads', why: 'tools dotslash fetches again when they are run' },
  { path: '.cache/claude-cli-nodejs', keep: 'downloads', why: "Claude Code's MCP server logs" },
  {
    path: '.cache/ms-playwright',
    keep: 'versions',
    why: 'browsers of earlier Playwright versions; `playwright install` fetches one again',
  },
  { path: '.local/share/claude/versions', keep: 'versions', why: "Claude Code's earlier versions; it runs the newest" },
];

// chromium-1255 -> chromium, 2.1.339 -> '' (one kind), .links -> .links
const kindOf = (name: string): string => name.replace(/-?\d[\d.]*$/, '');

function versionOrder(a: string, b: string): number {
  const nums = (s: string): number[] => (/\d[\d.]*$/.exec(s)?.[0] ?? '').split('.').map(Number);
  const [x, y] = [nums(a), nums(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

interface Use {
  last: number; // epoch s a file in it was last read (where the disk keeps read times) or anything written
  bytes: number; // what removing it frees: files linked nowhere else
  linked: boolean; // a file in it is linked elsewhere too
}

function useOf(parent: SafeFolder, name: string): Use {
  const use: Use = { last: 0, bytes: 0, linked: false };
  const add = (folder: SafeFolder, entry: string): void => {
    const st = folder.lstat(entry);
    if (!st) return;
    use.last = Math.max(use.last, st.mtimeMs / 1000);
    if (st.isDirectory()) return; // its read time is this walk's own
    use.last = Math.max(use.last, st.atimeMs / 1000);
    if (st.nlink === 1) use.bytes += st.blocks * 512;
    else use.linked = true;
  };
  const visit = (folder: SafeFolder, depth: number): void => {
    for (const e of folder.entries()) {
      add(folder, e.name);
      if (!e.dir || depth <= 1) continue;
      using sub = open(folder, e.name);
      if (sub) visit(sub, depth - 1);
    }
  };
  add(parent, name);
  using sub = open(parent, name);
  if (sub) visit(sub, MAX_DEPTH);
  return use;
}

// The entries of `cache` (open) that go now.
export function staleIn(cache: SafeFolder, c: Cache, now: number, over: boolean, days = CACHE_DAYS): [string, Use][] {
  const names = cache.entries().map((e) => e.name);
  const newest = new Set<string>();
  if (c.keep === 'versions') {
    const byKind = new Map<string, string>();
    for (const n of names) {
      const best = byKind.get(kindOf(n));
      if (best === undefined || versionOrder(n, best) > 0) byKind.set(kindOf(n), n);
    }
    for (const n of byKind.values()) newest.add(n);
  }
  const out: [string, Use][] = [];
  for (const name of names) {
    if (newest.has(name)) continue;
    const use = useOf(cache, name);
    if (c.unlinked && use.linked) continue;
    if (over || now - use.last >= days * DAY) out.push([name, use]);
  }
  return out;
}

// Every cache of CACHES in the home (`home` below `base`, reached without following a link) trimmed; `over`: the home is
// past its cap, so age doesn't matter. One item per cache that had something to go; `dry` only lists.
export function trimCaches(
  base: string,
  home: string,
  agent: string,
  dry: boolean,
  over: boolean,
  now = Date.now() / 1000,
  days = CACHE_DAYS,
): CleanupItem[] {
  const items: CleanupItem[] = [];
  for (const c of CACHES) {
    using cache = open(base, join(home, c.path));
    if (!cache) continue;
    const stale = staleIn(cache, c, now, over, days);
    if (!stale.length) continue;
    let bytes = 0;
    for (const [name, use] of stale) bytes += dry ? use.bytes : cache.removeTree(name);
    const age = over ? 'the home is past its storage cap' : `untouched ${days} days`;
    const which = c.keep === 'versions' ? 'older entries' : 'entries';
    items.push({
      kind: 'files',
      agent,
      name: `${stale.length} ${which} of ~/${c.path}`,
      outcome: 'cleaned',
      why: `${c.why} (${age})`,
      bytes,
    });
  }
  return items;
}
