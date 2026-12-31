// Caches in a home that only speed things up and come back on demand, trimmed by the cleanup in every agent's home (on
// the host, as root, through open folders: the agent can write there) and in the host agent's. Claude's and Codex's
// transcripts (.claude/projects, .codex/sessions) are not caches: the scan handles them on their own terms.
import { HOUR_MS } from '@agentlab/platform/utils/time';

export const CACHE_DAYS = 14; // an entry untouched this long goes; while storage fills up, at once (or after its `rest`)

export interface Cache {
  path: string; // in the home
  // downloads: each entry goes once untouched; versions: every entry but the newest of each kind goes once untouched
  keep: 'downloads' | 'versions';
  unlinked?: boolean; // only entries none of whose files are linked elsewhere too (removing those frees nothing)
  rest?: number; // ms an entry is left alone even while storage fills up: a build may be using it
  only?: RegExp; // the entries' names, where the folder holds other files too
  why: string;
}

// Chromium's caches in the profiles of an agent's own browser and of T3's: pages, and their compiled scripts. A running
// browser fetches a missing entry again; only entries go, never the cache's index.
const PROFILES = ['.chrome-profile/Default', '.t3/userdata/server-browser/profiles/default/Default'];
const BROWSER_CACHES = PROFILES.flatMap((profile) =>
  ['Cache/Cache_Data', 'Code Cache/js', 'Code Cache/wasm'].map((folder): Cache => ({
    path: `${profile}/${folder}`,
    keep: 'downloads',
    only: /^[0-9a-f]{16}_[01s]$/,
    why: 'what the browser fetches or compiles again; sign-ins and site data are kept elsewhere',
  })),
);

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
  {
    path: '.cache/blood/v1/ws',
    keep: 'downloads',
    rest: HOUR_MS,
    why: "Blood's build of each checkout, several GB each; its next build makes it again",
  },
  {
    path: '.cache/blood/objs',
    keep: 'downloads',
    rest: 10 * HOUR_MS,
    why: "Blood's compiled objects; a build that needs one compiles it again",
  },
  { path: '.cache/dotslash', keep: 'downloads', why: 'tools dotslash fetches again when they are run' },
  { path: '.cache/claude-cli-nodejs', keep: 'downloads', why: "Claude Code's MCP server logs" },
  {
    path: '.cache/ms-playwright',
    keep: 'versions',
    why: 'browsers of earlier Playwright versions; `playwright install` fetches one again',
  },
  { path: '.local/share/claude/versions', keep: 'versions', why: "Claude Code's earlier versions; it runs the newest" },
  ...BROWSER_CACHES,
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

export interface Use {
  last: number; // epoch ms a file in it was last read (where the disk keeps read times) or anything written
  bytes: number; // what removing it frees: files linked nowhere else
  linked: boolean; // a file in it is linked elsewhere too
}

// The names that stay whatever their age: for `versions`, the newest of each kind.
export function newestKept(names: readonly string[], keep: Cache['keep']): Set<string> {
  const newest = new Set<string>();
  if (keep !== 'versions') return newest;
  const byKind = new Map<string, string>();
  for (const n of names) {
    const best = byKind.get(kindOf(n));
    if (best === undefined || versionOrder(n, best) > 0) byKind.set(kindOf(n), n);
  }
  for (const n of byKind.values()) newest.add(n);
  return newest;
}
