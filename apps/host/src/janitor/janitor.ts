// Per-agent tidy, the host queue's `janitor` job (twice a day, at 90 % full, or from the hub): Docker leftovers (old
// unused volumes too), idle worktrees, rebuildable folders in scratch projects left alone for a week, old Turborepo
// cache entries, old agent transcripts, shared package files, and caches when storage is full. `dry` only lists.
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statfsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { ClusterJson } from '@agentlab/cluster';
import type { Host } from '../context.ts';
import { isMount } from '../watch/storage.ts';
import { dedupe } from './dedupe.ts';

export const SETTLED_HOURS = 6;
export const ORPHAN_DAYS = 2;
export const CACHES_AT = 70;
export const NOTICE_DAYS = 3; // untouched this long, a worktree with unsaved work goes too (saved as a ref)
export const SCRATCH_DAYS = 7; // untouched this long, a scratch project in the agent's home loses its rebuildable folders
export const SCRATCH_FULL_DAYS = 2; // the same while its storage fills up (CACHES_AT): a weekly project reinstalls them
export const TURBO_DAYS = 3; // a Turborepo cache entry (.turbo/cache) this old goes; every entry while storage fills
export const TRANSCRIPT_DAYS = 30; // Claude's and Codex's own session files this old go (T3 keeps each chat's record)
export const TRANSCRIPT_FULL_DAYS = 14; // the same while storage fills
const TRANSCRIPTS = ['home/.claude/projects', 'home/.codex/sessions']; // under the agent's folder
const ASK_T3_MS = 120_000;
const DAY = 86400;

export const DOCKER_PRUNE = `docker info >/dev/null 2>&1 || exit 0
docker container prune -f --filter until=24h >/dev/null
docker image prune -af --filter "until=\${IMAGES_AGE:-24h}" | tail -1
docker builder prune -af | tail -1
docker volume prune -f | tail -1
cut=$(( $(date +%s) - 86400 )) n=0
for v in $(docker volume ls -qf dangling=true); do
  t=$(date -d "$(docker volume inspect -f '{{.CreatedAt}}' "$v" 2>/dev/null)" +%s 2>/dev/null || echo "$cut")
  [ "$t" -lt "$cut" ] && docker volume rm "$v" >/dev/null 2>&1 && n=$((n + 1))
done
[ "$n" -eq 0 ] || echo "removed $n unused volumes older than a day"
true`;

// Every run. Not bun's cache: its files are hardlinked into every node_modules, so removing it frees nothing and the
// next install would make full copies again.
export const CLEAR_CACHES = `npm cache clean --force 2>/dev/null
command -v pnpm >/dev/null && (cd /workspace && pnpm store prune >/dev/null 2>&1)
command -v brew >/dev/null && brew cleanup -s >/dev/null 2>&1
rm -rf ~/.cache/pip  # downloads only; there may be no pip command to purge it
command -v uv >/dev/null && uv cache clean >/dev/null 2>&1
for b in ~/.cache/puppeteer/*/; do ls -dt "$b"*/ 2>/dev/null | tail -n +2 | xargs -r rm -rf; done
rm -rf ~/.cache/node-gyp ~/.cache/go-build; true`;

// Only when the agent's storage is filling up: caches that cost a download to bring back.
export const CLEAR_MORE = `rm -rf ~/.cache/huggingface ~/.cache/dotslash ~/.cache/ms-playwright ~/.cache/puppeteer
command -v cargo >/dev/null && rm -rf ~/.cargo/registry/cache; true`;

interface Entry {
  name: string;
  path: string;
  dir: boolean; // a real folder (a link to one is not)
  link: boolean;
}

function entries(dir: string): Entry[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .map((e) => ({ name: e.name, path: join(dir, e.name), dir: e.isDirectory(), link: e.isSymbolicLink() }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
}

const mtime = (path: string): number => lstatSync(path).mtimeMs / 1000;

// Per worktree path when its last chat finished (null while one is live), from the agent itself (agent-t3 in its image
// reads its T3 database); undefined when it couldn't answer or has no database yet.
export async function chatsDone(host: Host, cid: string): Promise<Map<string, number | null> | undefined> {
  const { code, out } = await host.run(['docker', 'exec', '-u', 'agent', cid, 'agent-t3', 'worktrees'], {
    timeoutMs: ASK_T3_MS,
  });
  if (code !== 0) return undefined;
  let got: unknown;
  try {
    got = JSON.parse(out);
  } catch {
    return undefined;
  }
  if (typeof got !== 'object' || got === null || Array.isArray(got)) return undefined;
  const done = new Map<string, number | null>();
  for (const [wt, since] of Object.entries(got as Record<string, unknown>)) {
    if (since !== null && typeof since !== 'number') return undefined; // garbage
    done.set(wt, since);
  }
  return done;
}

// Worktrees (agent-side paths) whose chats have all been done long enough, per the agent's T3 database; none while the
// agent can't say.
export async function idleWorktrees(
  host: Host,
  cid: string,
  root: string,
  now = Date.now() / 1000,
  hours = SETTLED_HOURS,
  days = ORPHAN_DAYS,
): Promise<string[]> {
  const doneSince = await chatsDone(host, cid);
  if (!doneSince) return [];
  const base = `${root}/workspace/worktrees`;
  const found: string[] = []; // T3 makes worktrees/<repo>/<name>; a chat's own `git worktree add` may make worktrees/<name>
  for (const repo of entries(base)) {
    if (existsSync(`${repo.path}/.git`) && statSync(`${repo.path}/.git`).isFile()) found.push(repo.name);
    else if (repo.dir) {
      for (const n of entries(repo.path)) {
        const git = `${n.path}/.git`;
        if (existsSync(git) && statSync(git).isFile()) found.push(`${repo.name}/${n.name}`);
      }
    }
  }
  const out: string[] = [];
  for (const rel of found) {
    const wt = `/workspace/worktrees/${rel}`;
    if (!doneSince.has(wt)) {
      if (now - statSync(`${base}/${rel}`).mtimeMs / 1000 > days * DAY) out.push(wt); // orphan: no chat knows it
    } else {
      const since = doneSince.get(wt);
      if (since !== null && since !== undefined && now - since > hours * 3600) out.push(wt);
    }
  }
  return out;
}

// A folder an install brings back: node_modules, or a Python environment by any name (its pyvenv.cfg says so).
export function rebuildable(e: Entry): boolean {
  return (
    !e.link &&
    (e.name === 'node_modules' || (existsSync(`${e.path}/pyvenv.cfg`) && statSync(`${e.path}/pyvenv.cfg`).isFile()))
  );
}

// The newest modification time under `top`, not looking inside rebuildable folders.
function newest(top: string): number {
  let latest = statSync(top).mtimeMs / 1000;
  const visit = (dir: string): void => {
    for (const e of entries(dir)) {
      if (e.dir) {
        if (!rebuildable(e)) visit(e.path);
      } else {
        try {
          latest = Math.max(latest, mtime(e.path));
        } catch {
          continue;
        }
      }
    }
  };
  visit(top);
  return latest;
}

// Space removing `path` gives back: files linked elsewhere too (bun's store) free nothing.
function size(path: string): number {
  let total = 0;
  const visit = (dir: string): void => {
    for (const e of entries(dir)) {
      if (e.dir) visit(e.path);
      else {
        try {
          const st = lstatSync(e.path);
          if (st.nlink === 1) total += st.blocks * 512;
        } catch {
          continue;
        }
      }
    }
  };
  visit(path);
  return total;
}

// Rebuildable folders (node_modules, Python environments) in the agent's home scratch projects nobody touched for `days`.
export function staleBuilds(root: string, now = Date.now() / 1000, days = SCRATCH_DAYS, depth = 4): string[] {
  const out: string[] = [];
  for (const project of entries(`${root}/home`)) {
    if (project.name.startsWith('.') || !project.dir) continue;
    const found: string[] = [];
    const visit = (dir: string, level: number): void => {
      if (level >= depth) return;
      for (const e of entries(dir)) {
        if (!e.dir) continue;
        if (rebuildable(e)) found.push(e.path);
        else if (e.name !== '.git') visit(e.path, level + 1);
      }
    };
    visit(project.path, 0);
    if (found.length && now - newest(project.path) > days * DAY) out.push(...found);
  }
  return out;
}

function older(path: string, now: number, days: number): boolean {
  try {
    return now - mtime(path) >= days * DAY;
  } catch {
    return false;
  }
}

// Turborepo cache entries (.turbo/cache) written `days` ago or more, in the agent's repos, worktrees and copies
// (workspace and home): Turborepo never prunes its own cache.
export function turboEntries(root: string, now = Date.now() / 1000, days = TURBO_DAYS, depth = 6): string[] {
  const out: string[] = [];
  const visit = (dir: string, level: number): void => {
    if (level >= depth) return;
    const here = entries(dir);
    const turbo = here.find((e) => e.name === '.turbo');
    const cache = `${dir}/.turbo/cache`;
    if (turbo?.dir && existsSync(cache) && statSync(cache).isDirectory()) {
      out.push(
        ...entries(cache)
          .filter((e) => older(e.path, now, days))
          .map((e) => e.path),
      );
    }
    for (const e of here) {
      if (e.dir && !['node_modules', '.git', '.turbo'].includes(e.name)) visit(e.path, level + 1);
    }
  };
  for (const top of [`${root}/workspace`, `${root}/home`]) visit(top, 0);
  return out;
}

// Claude's and Codex's session files not written for `days`.
export function oldTranscripts(root: string, now = Date.now() / 1000, days = TRANSCRIPT_DAYS): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const e of entries(dir)) {
      if (e.dir) visit(e.path);
      else if (older(e.path, now, days)) out.push(e.path);
    }
  };
  for (const sub of TRANSCRIPTS) visit(`${root}/${sub}`);
  return out;
}

// [paths, bytes freed] removing each (a folder with what is in it); `dry` only counts.
export function clear(paths: readonly string[], dry: boolean): [string[], number] {
  let freed = 0;
  for (const p of paths) {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (!st.isDirectory()) {
      if (st.nlink === 1) freed += st.blocks * 512;
      if (!dry) rmSync(p, { force: true });
      continue;
    }
    freed += size(p);
    if (!dry) rmSync(p, { recursive: true, force: true });
  }
  return [[...paths], freed];
}

export function clearBuilds(root: string, days = SCRATCH_DAYS, dry = false): [string[], number] {
  return clear(staleBuilds(root, Date.now() / 1000, days), dry);
}

// The running agent container; under Coolify its project label is the service uuid.
export async function container(host: Host, agentId: string): Promise<string | undefined> {
  const stack = `agentlab-agent-${agentId}`;
  let project = stack;
  try {
    project = readFileSync(join(host.paths.compose, stack, '.coolify-service-uuid'), 'utf8').trim() || stack;
  } catch {
    project = stack;
  }
  const { out } = await host.run([
    'docker',
    'ps',
    '-q',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '--filter',
    'label=com.docker.compose.service=agent',
  ]);
  return out.split(/\s+/).filter(Boolean)[0];
}

function used(path: string): [number, number] {
  const s = statfsSync(path);
  return [(s.blocks - s.bfree) * s.bsize, s.blocks * s.bsize];
}

const gb = (bytes: number): string => (bytes / 1e9).toFixed(1);

export async function tidy(
  host: Host,
  agent: ClusterJson['agents'][number],
  dry: boolean,
): Promise<[string[], number]> {
  const root = agent.path;
  const unit = agent.storage_unit || root;
  const cid = await container(host, agent.id);
  if (!cid || !existsSync(root) || (agent.storage_unit && !isMount(unit))) return [[], 0];
  const lines: string[] = [];
  const [before, total] = used(unit);
  const full = total > 0 && (100 * before) / total >= CACHES_AT; // filling up: unused images of any age, more caches
  const long = { timeoutMs: 1_800_000 };
  if (!dry) {
    const age = full ? ['-e', 'IMAGES_AGE=1h'] : [];
    const pruned = (await host.run(['docker', 'exec', ...age, '-u', 'agent', cid, 'sh', '-c', DOCKER_PRUNE], long)).out;
    lines.push(
      ...pruned
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => `${agent.id}: ${l}`),
    );
  }
  const trees = `${(await idleWorktrees(host, cid, root, Date.now() / 1000, full ? 0 : SETTLED_HOURS)).join('\n')}\n`;
  const env = ['-e', `DRY=${dry ? '1' : ''}`, '-e', `NOTICE_DAYS=${NOTICE_DAYS}`];
  const removed = (
    await host.run(['docker', 'exec', '-i', ...env, '-u', 'agent', cid, 'agent-worktree-remove'], {
      ...long,
      stdin: trees,
    })
  ).out;
  lines.push(`${agent.id}: ${removed ? (removed.split('\n').at(-1) ?? '') : 'no worktrees'}`);
  const verb = dry ? 'would remove' : 'removed';
  let days = full ? SCRATCH_FULL_DAYS : SCRATCH_DAYS;
  const [gone, freedBuilds] = clear(staleBuilds(root, Date.now() / 1000, days), dry);
  if (gone.length) {
    const folders = [...new Set(gone.map((g) => relative(`${root}/home`, g).split('/')[0] ?? ''))].sort();
    lines.push(
      `${agent.id}: ${verb} ${gone.length} node_modules/Python environment folders (${gb(freedBuilds)} GB) in scratch ` +
        `folders untouched ${days} days: ${folders.join(', ')}`,
    );
  }
  const [turbo, freedTurbo] = clear(turboEntries(root, Date.now() / 1000, full ? 0 : TURBO_DAYS), dry);
  if (turbo.length) {
    const kept = full ? 'all of them while storage fills' : `${TURBO_DAYS} days old or more`;
    lines.push(`${agent.id}: ${verb} ${turbo.length} Turborepo cache entries (${gb(freedTurbo)} GB, ${kept})`);
  }
  days = full ? TRANSCRIPT_FULL_DAYS : TRANSCRIPT_DAYS;
  const [talk, freedTalk] = clear(oldTranscripts(root, Date.now() / 1000, days), dry);
  if (talk.length) {
    lines.push(
      `${agent.id}: ${verb} ${talk.length} Claude/Codex session files untouched ${days} days (${gb(freedTalk)} GB)`,
    );
  }
  const [n, saved] = dedupe([`${root}/workspace`, `${root}/home`], dry);
  if (n) lines.push(`${agent.id}: ${dry ? 'would share' : 'shared'} ${n} identical package files (${gb(saved)} GB)`);
  if (!dry) {
    await host.run(
      ['docker', 'exec', '-u', 'agent', cid, 'bash', '-lc', CLEAR_CACHES + (full ? `\n${CLEAR_MORE}` : '')],
      long,
    );
    lines.push(
      `${agent.id}: package caches cleared` +
        (full ? `, downloaded browsers and models too (its storage at ${CACHES_AT} % or more)` : ''),
    );
  }
  return [lines, Math.max(0, before - used(unit)[0])];
}

// Hands the blocks freed inside each disk image back to the host disk (the images are sparse files).
export async function trim(
  host: Host,
  cfg: Pick<ClusterJson, 'agents'>,
  dry: boolean,
  mounted = isMount,
): Promise<string[]> {
  const units = [...new Set(cfg.agents.map((a) => a.storage_unit).filter(Boolean))].sort();
  const out: string[] = [];
  for (const unit of units) {
    if (mounted(unit) && !dry) {
      const line = (await host.run(['fstrim', '-v', unit], { timeoutMs: 1_800_000 })).out.trim();
      if (line) out.push(line);
    }
  }
  return out;
}

export interface Parts {
  tidy: typeof tidy;
  trim: typeof trim;
}

// The whole cleanup: every agent tidied, every disk trimmed, one closing event on the hub's feed (which the storage
// breakdown watches to know it is out of date).
export async function janitor(
  host: Host,
  dry = false,
  parts: Parts = { tidy, trim },
): Promise<{ report: string[]; freed: number }> {
  const cfg = host.cluster();
  const report: string[] = [];
  let freed = 0;
  for (const a of cfg.agents) {
    const [lines, gone] = await parts.tidy(host, a, dry);
    report.push(...lines);
    freed += gone;
  }
  report.push(...(await parts.trim(host, cfg, dry)));
  if (!dry) {
    const title = freed >= 5e7 ? `Cleanup freed ${gb(freed)} GB` : 'Cleanup: nothing to free';
    host.store.event('cleanup', title, report.join(' · ').slice(0, 600));
  }
  return { report, freed };
}
