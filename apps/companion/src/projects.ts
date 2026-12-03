// Where a new T3 chat starts: one route() for every chat the companion starts, each answer explicit.
// Every T3 project has a kind: work (a codebase: the only places a chat is ever routed to), home (a companion's own
// folder, /workspace/companions/<name>: never chat work, so its own name in an ask leads nowhere), none (folderless).
// Every route says by what it was chosen (strongest first): repo (a review: its repository's project), named (the ask
// names it), channel (named after it), thread (the thread mentions it), topic (shared words with its past chats),
// default, checkout (a review of a repository with no project), earlier (a task from before routes were recorded).
import type { RouteBy } from '@agentlab/companion-store';
import { ROUTE_BY } from '@agentlab/companion-store';
import { Project, Thread, readT3 } from '@agentlab/t3db';
import { desc, isNull } from 'drizzle-orm';
import { basename, relative } from 'node:path';
import { NAME, defaultProject } from './config.ts';
import type { Route } from './shapes.ts';
import { dbPath } from './t3.ts';

export type Kind = 'work' | 'home' | 'none';
export type Purpose = 'task' | 'ask' | 'review' | 'errand' | 'draft';
export const PURPOSES: Readonly<Record<Purpose, readonly RouteBy[]>> = {
  task: ['named', 'channel', 'thread', 'topic', 'default'],
  ask: ['named', 'channel', 'thread', 'topic', 'default'],
  review: ['repo', 'checkout'],
  errand: ['default'],
  draft: ['default'],
};
export const HOMES = '/workspace/companions/';

const STOP = new Set(
  `this that with from your have will what when where which their there about into fix fixed
fixing check update updates add adding remove make need please could would should still also just more
some than then them they were been being does done work working issue issues page bug bugs error
errors test tests daily audit review simplify simplification service services draft three thread`.split(/\s+/),
);

export interface Profile {
  title: string;
  root: string;
  names: Set<string>;
  vocab: Set<string>;
}

export function kindOf(title: string | null, root: string | null): Kind {
  const r = (root ?? '').replace(/\/+$/, '');
  if (!r || r === '/workspace' || title === 'No project' || title === 'workspace') return 'none';
  return `${r}/`.startsWith(HOMES) ? 'home' : 'work';
}

export function made(project: string, by: RouteBy, why: string): Route {
  if (!ROUTE_BY.includes(by)) throw new Error(`unknown route '${by}'`);
  return { project, by, why };
}

let profilesOf: () => Map<string, Profile> = readProfiles;

// Tests read made-up projects.
export function useProfiles(fn: (() => Map<string, Profile>) | null): void {
  profilesOf = fn ?? readProfiles;
}

// The route for a new chat; never throws for a known purpose and never lands outside a work project.
// byName (config.FEATURES route_by_name): only a name in the ask or its channel moves it off the default project; no
// guesses from words the thread or other chats share.
export function route(purpose: Purpose, ask = '', context = '', channel = '', repo = '', byName = false): Route {
  let profiles = new Map<string, Profile>();
  let failed = '';
  try {
    profiles = profilesOf();
  } catch (error) {
    failed = error instanceof Error ? error.name : 'Error';
  }
  const home = defaultOf(profiles);
  if (purpose === 'review') {
    const root = forRepo(profiles, repo);
    return root ? made(root, 'repo', repo) : made(home, 'checkout', `no project for ${repo}`);
  }
  if (PURPOSES[purpose].includes('named') && profiles.size) {
    const found = scored(profiles, ask, context, channel);
    if (found && !(byName && found.by !== 'named' && found.by !== 'channel')) return found;
  }
  return made(home, 'default', failed ? `T3 unreadable (${failed})` : 'nothing named a project');
}

// The default project setting, unless it is not a work project; then the shallowest work project.
function defaultOf(profiles: Map<string, Profile>): string {
  const want = defaultProject().replace(/\/+$/, '');
  if (kindOf('', want) === 'work') return want;
  const roots = [...profiles.values()].map((p) => p.root).sort((a, b) => a.length - b.length);
  return roots[0] ?? want;
}

// Topic words: 4+ letters, plurals folded, stop words dropped.
export function wordsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/(?<![\w-])[a-z]{4,}(?![\w-])/g)) {
    const word = m[0];
    const stem = word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
    if (!STOP.has(stem)) out.add(stem);
  }
  return out;
}

// Per work project: identifying names/paths/repos and distinctive words from its chat titles.
function readProfiles(): Map<string, Profile> {
  const { projs, titles, repos } = readT3(dbPath(), (db) => {
    const projs = new Map<string, [string, string]>();
    for (const p of db.select().from(Project).where(isNull(Project.deletedAt)).all()) {
      if (kindOf(p.title, p.workspaceRoot) === 'work') projs.set(p.projectId, [p.title ?? '', p.workspaceRoot ?? '']);
    }
    const titles = new Map<string, string[]>();
    const repos = new Map<string, Set<string>>();
    const rows = db
      .select({ pid: Thread.projectId, title: Thread.title, payload: Thread.payload })
      .from(Thread)
      .where(isNull(Thread.deletedAt))
      .orderBy(desc(Thread.createdAt))
      .limit(1500)
      .all();
    for (const r of rows) {
      if (r.pid === null || !projs.has(r.pid)) continue;
      const list = titles.get(r.pid) ?? [];
      list.push(r.title ?? '');
      titles.set(r.pid, list);
      const prs = r.payload['pullRequests'];
      for (const pr of Array.isArray(prs) ? prs : []) {
        const repo = typeof pr === 'object' && pr !== null ? (pr as Record<string, unknown>)['repository'] : undefined;
        if (typeof repo === 'string' && repo) {
          const set = repos.get(r.pid) ?? new Set<string>();
          set.add(repo.toLowerCase());
          repos.set(r.pid, set);
        }
      }
    }
    return { projs, titles, repos };
  });
  return profilesFrom(projs, titles, repos);
}

// The profiles from what T3 says (kept apart from the read so tests can check the scoring).
export function profilesFrom(
  projs: Map<string, [string, string]>,
  titles: Map<string, string[]>,
  repos: Map<string, Set<string>>,
): Map<string, Profile> {
  const counts = new Map<string, Map<string, number>>([...projs.keys()].map((pid) => [pid, new Map()]));
  const total = [...titles.values()].reduce((n, ts) => n + ts.length, 0) || 1;
  for (const [pid, ts] of titles) {
    const c = counts.get(pid);
    if (!c) continue;
    for (const t of ts) for (const w of wordsOf(t)) c.set(w, (c.get(w) ?? 0) + 1);
  }
  const repoOwner = new Map<string, string>(); // repo -> its shallowest project
  for (const [pid, rs] of repos) {
    for (const r of rs) {
      const was = repoOwner.get(r);
      if (was === undefined || (projs.get(pid)?.[1].length ?? 0) < (projs.get(was)?.[1].length ?? 0))
        repoOwner.set(r, pid);
    }
  }
  const me = NAME.toLowerCase();
  const out = new Map<string, Profile>();
  for (const [pid, [title, root]] of projs) {
    const base = basename(root).toLowerCase();
    const rel = relative('/workspace', root).toLowerCase();
    const names = new Set([title.toLowerCase(), base, base.replaceAll('-', ' '), rel]);
    if (rel.includes('/')) names.add(rel.slice(rel.indexOf('/') + 1));
    for (const [r, own] of repoOwner) if (own === pid) names.add(r);
    out.set(pid, {
      title,
      root,
      names: new Set([...names].filter((n) => n.length >= 3 && n !== me)),
      vocab: new Set(),
    });
  }
  const nameWords = new Set([...out.values()].flatMap((p) => [...p.names].flatMap((n) => n.match(/[a-z]{4,}/g) ?? [])));
  const everyWord = new Set([...counts.values()].flatMap((c) => [...c.keys()]));
  const sumOf = (w: string, skip?: string): number =>
    [...counts].filter(([q]) => q !== skip).reduce((n, [, c]) => n + (c.get(w) ?? 0), 0);
  const common = new Set([...everyWord].filter((w) => sumOf(w) > 0.15 * total));
  for (const [pid, p] of out) {
    for (const [w, n] of counts.get(pid) ?? []) {
      if (n >= 2 && n > sumOf(w, pid) && !nameWords.has(w) && !common.has(w) && w !== me) p.vocab.add(w);
    }
  }
  return out;
}

// The work project for GitHub repo owner/name, or null.
function forRepo(profiles: Map<string, Profile>, repo: string): string | null {
  if (!repo) return null;
  const full = repo.toLowerCase();
  const name = full.split('/').at(-1) ?? full;
  const byRepo = [...profiles.values()].filter((p) => p.names.has(full));
  const byName = [...profiles.values()].filter((p) => basename(p.root).toLowerCase() === name);
  const found = (byRepo.length ? byRepo : byName).sort((a, b) => a.root.length - b.root.length);
  return found[0]?.root ?? null;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hit(name: string, text: string): boolean {
  return new RegExp(`(?<![\\w-])${escape(name)}(?![\\w-])`).test(text);
}

// The best-evidenced work project as a route, or null when nothing points anywhere.
function scored(profiles: Map<string, Profile>, ask: string, context: string, channel: string): Route | null {
  const askL = ask.toLowerCase();
  const ctxL = context.toLowerCase();
  const chan = ` ${channel.toLowerCase().replace(/[_\-.]+/g, ' ')} `;
  const topicWords = wordsOf(`${ask} ${context}${chan}`);
  const scores: [number, number, string, RouteBy, string][] = [];
  for (const p of profiles.values()) {
    const names = [...p.names];
    const named = names.filter((n) => hit(n, askL));
    const inChannel = names.filter((n) => !n.includes('/') && hit(n.replaceAll('-', ' '), chan));
    const inThread = names.filter((n) => hit(n, ctxL));
    const topical = [...p.vocab].filter((w) => topicWords.has(w)).sort();
    const score =
      100 * Number(named.length > 0) +
      30 * Number(inChannel.length > 0) +
      5 * inThread.length +
      (topical.length >= 2 ? Math.min(topical.length, 6) : 0);
    if (!score) continue;
    if (named[0] !== undefined) scores.push([score, p.root.length, p.root, 'named', `the ask names "${named[0]}"`]);
    else if (inChannel.length) scores.push([score, p.root.length, p.root, 'channel', `#${channel}`]);
    else if (inThread[0] !== undefined)
      scores.push([score, p.root.length, p.root, 'thread', `the thread mentions "${inThread[0]}"`]);
    else scores.push([score, p.root.length, p.root, 'topic', topical.slice(0, 4).join(', ')]);
  }
  // Python sorts the tuples in reverse: highest score, then the longer root, then the larger name
  scores.sort((a, b) => b[0] - a[0] || b[1] - a[1] || (a[2] < b[2] ? 1 : a[2] > b[2] ? -1 : 0));
  const best = scores[0];
  if (!best || best[0] < 2) return null;
  return made(best[2], best[3], best[4]);
}
