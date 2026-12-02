// Where newer versions come from, each taken only once it has been published for the grace period (a supply-chain
// rule: a bad release is usually pulled within days): npm packages (Drizzle on its rc/beta line), Bun from its GitHub
// releases, Valkey's image from Docker Hub.
import { z } from 'zod';

export const GRACE_MS = 7 * 24 * 3600 * 1000;
export const PRERELEASE_LINE = new Set(['drizzle-orm', 'drizzle-kit']); // the owner wants their newest rc/beta
const VALKEY_TAG = /^(\d+)\.(\d+)\.(\d+)-alpine$/;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface Sources {
  npm: string; // registry base
  github: string; // api base
  dockerHub: string; // api base
  fetch: Fetch;
}

export const SOURCES: Sources = {
  npm: 'https://registry.npmjs.org',
  github: 'https://api.github.com',
  dockerHub: 'https://hub.docker.com',
  fetch: (url, init) => fetch(url, init),
};

async function getJson(src: Sources, url: string): Promise<unknown> {
  const res = await src.fetch(url, { headers: { accept: 'application/json', 'user-agent': 'agentlab-deps' } });
  if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`);
  return res.json();
}

const newer = (a: string, b: string): boolean => Bun.semver.order(a, b) > 0;

function newest(versions: string[]): string | undefined {
  return versions.reduce<string | undefined>((best, v) => (best === undefined || newer(v, best) ? v : best), undefined);
}

const Packument = z.object({ time: z.record(z.string(), z.string()).default({}) });

// The newest version of an npm package past `current` and older than the grace period, or undefined.
export async function npmCandidate(
  src: Sources,
  name: string,
  current: string,
  now = Date.now(),
): Promise<string | undefined> {
  const meta = Packument.parse(await getJson(src, `${src.npm}/${name.replace('/', '%2f')}`));
  const line = PRERELEASE_LINE.has(name) ? /^\d+\.\d+\.\d+-(rc|beta)[.\d]*$/ : /^\d+\.\d+\.\d+$/;
  const aged = Object.entries(meta.time)
    .filter(([v, at]) => line.test(v) && now - Date.parse(at) >= GRACE_MS && newer(v, current))
    .map(([v]) => v);
  return newest(aged);
}

const Releases = z.array(
  z.object({ tag_name: z.string(), published_at: z.string().nullable(), prerelease: z.boolean(), draft: z.boolean() }),
);

// The newest Bun release past `current` older than the grace period.
export async function bunCandidate(src: Sources, current: string, now = Date.now()): Promise<string | undefined> {
  const releases = Releases.parse(await getJson(src, `${src.github}/repos/oven-sh/bun/releases?per_page=30`));
  const aged = releases
    .filter((r) => !r.draft && !r.prerelease && r.published_at && now - Date.parse(r.published_at) >= GRACE_MS)
    .map((r) => r.tag_name.replace(/^bun-v/, ''))
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v) && newer(v, current));
  return newest(aged);
}

const Tags = z.object({
  results: z.array(z.object({ name: z.string(), tag_last_pushed: z.string().nullable().optional() })),
});

// The newest valkey/valkey:<x.y.z>-alpine past `current` (an image reference) older than the grace period.
export async function valkeyCandidate(src: Sources, current: string, now = Date.now()): Promise<string | undefined> {
  const currentTag = current.split(':')[1] ?? '';
  const page = Tags.parse(
    await getJson(
      src,
      `${src.dockerHub}/v2/repositories/valkey/valkey/tags?page_size=100&name=alpine&ordering=last_updated`,
    ),
  );
  const version = (tag: string): string => tag.replace(/-alpine$/, '');
  const aged = page.results
    .filter((t) => VALKEY_TAG.test(t.name) && t.tag_last_pushed && now - Date.parse(t.tag_last_pushed) >= GRACE_MS)
    .map((t) => version(t.name))
    .filter((v) => newer(v, version(currentTag)));
  const best = newest(aged);
  return best === undefined ? undefined : `${current.split(':')[0] ?? 'valkey/valkey'}:${best}-alpine`;
}
