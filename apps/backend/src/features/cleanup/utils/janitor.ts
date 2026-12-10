// The cleanup, the host queue's `janitor` job (twice a day, at 90 % full, or from the hub; `janitor-preview` is the
// same with `dry`, which only lists, in seconds: it sizes no folder by walking it and leaves sharing package files to the
// real run). Per agent: orphaned processes (procs.ts), Docker leftovers (old unused volumes
// too), idle worktrees, rebuildable folders in scratch projects left alone for a week, old Turborepo cache entries, old
// agent transcripts, shared package files, and caches (caches.ts). The host agent's idle T3 worktrees and its caches
// (hostagent.ts). On the host: agentlab's own leftover
// containers, networks, volumes and temporary folders (leftovers.ts). Each run is kept in cleanup.json for the hub.
import { existsSync, statfsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { MAX_DEPTH, type SafeFolder } from '@agentlab/platform/files/safe';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { gigabytes } from '@agentlab/core/size-rules';
import type { CleanupItem } from '@agentlab/core/host';
import { COMPACT_AFTER, onWsl, writeCompactRequest } from '@agentlab/platform/storage/wsl';
import { runtime } from '@agentlab/core/runtime';
import { askAccounts } from '@/core/accounts-client.ts';
import type { Host } from '@/entry/host/context.ts';
import type { WatchStore } from '@/core/watch-folder.ts';
import { agentContainer } from '@/features/stacks/index.ts';
import { isMount, scannedRows } from '@/features/storage/index.ts';
import { DAY } from './age.ts';
import { trimCaches } from './caches.ts';
import { dedupe } from './dedupe.ts';
import { T3_TREES, tidyHostAgent } from './hostagent.ts';
import { leftovers } from './leftovers.ts';
import { cleanupLog, record } from './log.ts';
import { sweepProcesses } from './procs.ts';
import { entries, newestIn, open, rebuildableIn, removeTree } from './walk.ts';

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
// next install would make full copies again (caches.ts trims only its entries no node_modules uses).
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

// Per worktree path when its last chat finished (null while one is live), from the agent's Accounts app; undefined
// when it couldn't answer or its T3 has no database yet.
export async function chatsDone(
  host: Host,
  agentId: string,
  cid: string,
): Promise<Map<string, number | null> | undefined> {
  try {
    const { known, trees } = await askAccounts(host, agentId, cid, runtime.worktrees, {});
    return known ? new Map(Object.entries(trees).map(([wt, use]) => [wt, use.done])) : undefined;
  } catch {
    return undefined;
  }
}

// Worktrees (agent-side paths) whose chats have all been done long enough, per the agent's T3; none while the agent
// can't say.
export async function idleWorktrees(
  host: Host,
  agentId: string,
  cid: string,
  root: string,
  now = Date.now() / 1000,
  hours = SETTLED_HOURS,
  days = ORPHAN_DAYS,
  ask: () => Promise<Map<string, number | null> | undefined> = () => chatsDone(host, agentId, cid),
): Promise<string[]> {
  const doneSince = await ask();
  if (!doneSince) return [];
  // [on the host, in the agent]: the agent's T3 makes its worktrees in the workspace, a T3 on its defaults in its home
  const places = [
    [`${root}/workspace/worktrees`, '/workspace/worktrees'],
    [`${root}/home/${T3_TREES}`, `/home/agent/${T3_TREES}`],
  ] as const;
  // [path, agent-side path, thread folder]: T3 makes <repo>/<name>, or <project>/<thread>/<repo> for a project of several
  // repos (the thread folder then holds one worktree per repo); a chat's own `git worktree add` may make <name>
  const found: [string, string, string?][] = [];
  const isTree = (path: string): boolean => existsSync(`${path}/.git`) && statSync(`${path}/.git`).isFile();
  for (const [base, inside] of places) {
    for (const repo of entries(base)) {
      if (isTree(repo.path)) {
        found.push([repo.path, `${inside}/${repo.name}`]);
      } else if (repo.dir) {
        for (const n of entries(repo.path)) {
          const at = `${inside}/${repo.name}/${n.name}`;
          if (isTree(n.path)) found.push([n.path, at]);
          else if (n.dir)
            for (const r of entries(n.path)) if (isTree(r.path)) found.push([r.path, `${at}/${r.name}`, at]);
        }
      }
    }
  }
  const out: string[] = [];
  for (const [path, wt, thread] of found) {
    // A chat records the one repo it works in; the thread's other repos have no chat of their own and follow it.
    const uses = doneSince.has(wt)
      ? [doneSince.get(wt)]
      : thread
        ? [...doneSince].filter(([w]) => w.startsWith(`${thread}/`)).map(([, since]) => since)
        : [];
    if (!uses.length) {
      if (now - statSync(path).mtimeMs / 1000 > days * DAY) out.push(wt); // orphan: no chat knows it
    } else if (uses.every((since) => typeof since === 'number' && now - since > hours * 3600)) out.push(wt);
  }
  return out;
}

// The agent's folders below are walked through open folder handles: a link it planted (a symlinked .claude, a
// .turbo/cache pointing at /etc) is never followed, and `clear` reopens each path the same way before removing it.

// `fn` on each folder below `folder` (itself at `path`) down to `depth`, not into those `skip` names; a link is skipped.
function walkFolders(
  folder: SafeFolder,
  path: string,
  depth: number,
  fn: (f: SafeFolder, path: string) => void,
  skip: readonly string[] = [],
): void {
  fn(folder, path);
  if (depth <= 0) return;
  for (const e of folder.entries()) {
    if (!e.dir || skip.includes(e.name)) continue;
    using sub = open(folder, e.name); // gone, or a link by now: skipped
    if (sub) walkFolders(sub, join(path, e.name), depth - 1, fn, skip);
  }
}

// Rebuildable folders (node_modules, Python environments) in the agent's home scratch projects nobody touched for `days`.
export function staleBuilds(root: string, now = Date.now() / 1000, days = SCRATCH_DAYS, depth = 4): string[] {
  using home = open(root, 'home');
  if (!home) return [];
  const out: string[] = [];
  for (const project of home.entries()) {
    if (project.name.startsWith('.') || !project.dir) continue;
    using folder = open(home, project.name);
    if (!folder) continue;
    const found: string[] = [];
    const visit = (dir: SafeFolder, path: string, level: number): void => {
      if (level >= depth) return;
      for (const e of dir.entries()) {
        if (!e.dir) continue;
        if (rebuildableIn(dir, e.name)) found.push(join(path, e.name));
        else if (e.name !== '.git') {
          try {
            using sub = dir.folder(e.name);
            visit(sub, join(path, e.name), level + 1);
          } catch {
            continue;
          }
        }
      }
    };
    visit(folder, join(root, 'home', project.name), 0);
    if (found.length && now - newestIn(folder) > days * DAY) out.push(...found);
  }
  return out;
}

// Names in `folder` (files or folders) last changed `days` ago or more.
function olderIn(folder: SafeFolder, now: number, days: number): string[] {
  return folder
    .entries()
    .map((e) => e.name)
    .filter((name) => {
      const st = folder.lstat(name);
      return st !== undefined && now - st.mtimeMs / 1000 >= days * DAY;
    });
}

// Turborepo cache entries (.turbo/cache) written `days` ago or more, in the agent's repos, worktrees and copies
// (workspace and home): Turborepo never prunes its own cache.
export function turboEntries(root: string, now = Date.now() / 1000, days = TURBO_DAYS, depth = 6): string[] {
  const out: string[] = [];
  for (const top of ['workspace', 'home']) {
    using folder = open(root, top);
    if (!folder) continue;
    walkFolders(
      folder,
      join(root, top),
      depth - 1,
      (dir, path) => {
        using cache = open(dir, '.turbo/cache');
        if (cache) out.push(...olderIn(cache, now, days).map((name) => join(path, '.turbo/cache', name)));
      },
      ['node_modules', '.git', '.turbo'],
    );
  }
  return out;
}

// Claude's and Codex's session files not written for `days`.
export function oldTranscripts(root: string, now = Date.now() / 1000, days = TRANSCRIPT_DAYS): string[] {
  const out: string[] = [];
  for (const sub of TRANSCRIPTS) {
    using folder = open(root, sub);
    if (!folder) continue;
    walkFolders(folder, join(root, sub), MAX_DEPTH, (dir, path) => {
      const files = dir.entries().filter((e) => !e.dir);
      const old = new Set(olderIn(dir, now, days));
      out.push(...files.filter((e) => old.has(e.name)).map((e) => join(path, e.name)));
    });
  }
  return out;
}

// [paths, bytes freed] removing each (a folder with what is in it); every path is under the agent's folder `root`, and
// is reopened from there part by part, never through a link. `dry` only counts, and never walks a folder: its size is
// the storage page's last measure of it (`known`), or 0 when that didn't list it.
export function clear(
  root: string,
  paths: readonly string[],
  dry: boolean,
  known: (path: string) => number | undefined = () => undefined,
): [string[], number] {
  let freed = 0;
  for (const p of paths) {
    const rel = relative(root, p);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    const up = dirname(rel);
    using parent = open(root, up === '.' ? '' : up);
    const name = basename(rel);
    const st = parent?.lstat(name);
    if (!parent || !st) continue;
    if (!st.isDirectory()) {
      if (st.nlink === 1) freed += st.blocks * 512;
      if (!dry) parent.remove(name);
      continue;
    }
    if (dry) {
      freed += known(p) ?? 0;
      continue;
    }
    freed += removeTree(parent, name);
  }
  return [[...paths], freed];
}

export function clearBuilds(root: string, days = SCRATCH_DAYS, dry = false): [string[], number] {
  return clear(root, staleBuilds(root, Date.now() / 1000, days), dry);
}

// The storage page's last breakdown of the agent's folders (only those of SCAN_MIN_BYTES or more), by full path.
export function scannedSizes(store: WatchStore, agent: string, root: string): (path: string) => number | undefined {
  const sizes = new Map<string, number>();
  for (const [who, path, bytes] of scannedRows(store)) if (who === agent) sizes.set(join(root, path), bytes);
  return (path) => sizes.get(path);
}

// What the last real run said of the agent's identical package files: a dry run doesn't read them all.
function lastShared(store: WatchStore, agent: string): string {
  const last = cleanupLog(store).runs[0];
  if (!last) return 'no run has yet';
  const got = last.items.find((i) => i.agent === agent && i.name.endsWith(' identical package files'));
  return got ? `the last run shared ${got.name.split(' ')[0]} (${gb(got.bytes)} GB)` : 'the last run found none';
}

function used(path: string): [number, number] {
  const s = statfsSync(path);
  return [(s.blocks - s.bfree) * s.bsize, s.blocks * s.bsize];
}

const gb = (bytes: number): string => gigabytes(bytes, 1, 'decimal');

// The worktrees agent-worktree-remove's last line names: "removed 2 worktrees: app/a app/b (why); kept: app/c (why)".
export function worktreeItems(agent: string, line: string): CleanupItem[] {
  const m = /^(?:would remove|removed) \d+ worktrees:(.*?)(?:; kept:(.*))?$/.exec(line.trim());
  if (!m) return [];
  const out: CleanupItem[] = [];
  for (const [list, outcome] of [
    [m[1] ?? '', 'cleaned'],
    [m[2] ?? '', 'skipped'],
  ] as const) {
    for (const w of list.matchAll(/\s*(\S+)(?: \(([^)]*)\))?/g)) {
      const name = w[1] ?? '';
      if (!name || name === 'none') continue;
      const why = w[2] ?? (outcome === 'cleaned' ? 'its chats are done' : '');
      out.push({ kind: 'worktree', agent, name, outcome, why, bytes: 0 });
    }
  }
  return out;
}

export interface Tidied {
  lines: string[]; // for the activity feed
  freed: number; // bytes the agent's disk gained
  items: CleanupItem[];
}

export type Step = (text: string) => void; // what the cleanup is doing now, for the hub's page

export async function tidy(
  host: Host,
  agent: ClusterJson['agents'][number],
  dry: boolean,
  step: Step = () => undefined,
): Promise<Tidied> {
  const root = agent.path;
  const unit = agent.storage_unit || root;
  const id = agent.id;
  step(`Checking ${id}…`);
  const cid = await agentContainer(host, id);
  const files = (name: string, outcome: CleanupItem['outcome'], why: string, bytes = 0): CleanupItem => ({
    kind: 'files',
    agent: id,
    name,
    outcome,
    why,
    bytes,
  });
  if (!cid) return { lines: [], freed: 0, items: [files('the agent', 'skipped', 'not running')] };
  let asked: Promise<Map<string, number | null> | undefined> | undefined; // T3 asked once for both
  const chats = (): Promise<Map<string, number | null> | undefined> => (asked ??= chatsDone(host, id, cid));
  step(`Checking ${id}'s processes…`);
  const items = await sweepProcesses(host, id, cid, dry, { chats });
  if (!existsSync(root) || (agent.storage_unit && !isMount(unit))) {
    return { lines: [], freed: 0, items: [...items, files('its folder', 'skipped', 'its disk is not mounted')] };
  }
  const lines: string[] = [];
  const [before, total] = used(unit);
  const full = total > 0 && (100 * before) / total >= CACHES_AT; // filling up: unused images of any age, more caches
  const long = { timeoutMs: 1_800_000 };
  if (!dry) {
    step(`Pruning ${id}'s Docker…`);
    const age = full ? ['-e', 'IMAGES_AGE=1h'] : [];
    const pruned = (await host.run(['docker', 'exec', ...age, '-u', 'agent', cid, 'sh', '-c', DOCKER_PRUNE], long)).out;
    for (const l of pruned.split('\n').filter((x) => x.trim())) {
      lines.push(`${id}: ${l}`);
      items.push({ kind: 'docker', agent: id, name: "the agent's Docker", outcome: 'cleaned', why: l, bytes: 0 });
    }
  }
  step(`Checking ${id}'s worktrees…`);
  const idle = await idleWorktrees(
    host,
    id,
    cid,
    root,
    Date.now() / 1000,
    full ? 0 : SETTLED_HOURS,
    ORPHAN_DAYS,
    chats,
  );
  const trees = `${idle.join('\n')}\n`;
  const env = ['-e', `DRY=${dry ? '1' : ''}`, '-e', `NOTICE_DAYS=${NOTICE_DAYS}`];
  const removed = (
    await host.run(['docker', 'exec', '-i', ...env, '-u', 'agent', cid, 'agent-worktree-remove'], {
      ...long,
      stdin: trees,
    })
  ).out;
  const last = removed ? (removed.split('\n').at(-1) ?? '') : 'no worktrees';
  lines.push(`${id}: ${last}`);
  items.push(...worktreeItems(id, last));
  if (!removed)
    items.push({
      kind: 'worktree',
      agent: id,
      name: 'worktrees',
      outcome: 'skipped',
      why: "the agent couldn't say",
      bytes: 0,
    });
  const verb = dry ? 'would remove' : 'removed';
  const known = dry ? scannedSizes(host.store, id, root) : undefined;
  let days = full ? SCRATCH_FULL_DAYS : SCRATCH_DAYS;
  step(`Looking for old builds and caches in ${id}…`);
  const [gone, freedBuilds] = clear(root, staleBuilds(root, Date.now() / 1000, days), dry, known);
  if (gone.length) {
    const folders = [...new Set(gone.map((g) => relative(`${root}/home`, g).split('/')[0] ?? ''))].sort();
    lines.push(
      `${id}: ${verb} ${gone.length} node_modules/Python environment folders (${gb(freedBuilds)} GB) in scratch ` +
        `folders untouched ${days} days: ${folders.join(', ')}`,
    );
    const name = `${gone.length} node_modules and Python environments`;
    items.push(files(name, 'cleaned', `in scratch folders untouched ${days} days`, freedBuilds));
  }
  const [turbo, freedTurbo] = clear(root, turboEntries(root, Date.now() / 1000, full ? 0 : TURBO_DAYS), dry, known);
  if (turbo.length) {
    const kept = full ? 'all of them while storage fills' : `${TURBO_DAYS} days old or more`;
    lines.push(`${id}: ${verb} ${turbo.length} Turborepo cache entries (${gb(freedTurbo)} GB, ${kept})`);
    items.push(files(`${turbo.length} Turborepo cache entries`, 'cleaned', kept, freedTurbo));
  }
  days = full ? TRANSCRIPT_FULL_DAYS : TRANSCRIPT_DAYS;
  const [talk, freedTalk] = clear(root, oldTranscripts(root, Date.now() / 1000, days), dry, known);
  if (talk.length) {
    lines.push(`${id}: ${verb} ${talk.length} Claude/Codex session files untouched ${days} days (${gb(freedTalk)} GB)`);
    items.push(files(`${talk.length} Claude and Codex session files`, 'cleaned', `untouched ${days} days`, freedTalk));
  }
  for (const c of trimCaches(root, 'home', id, dry, full)) {
    lines.push(`${id}: ${verb} ${c.name} (${gb(c.bytes)} GB)`);
    items.push(c);
  }
  if (dry) {
    // reading every package file takes minutes: only a real run does it
    items.push(files('identical package files', 'skipped', `shared by the real run; ${lastShared(host.store, id)}`));
  } else {
    step(`Sharing identical package files in ${id}…`);
    const [n, saved] = await dedupe([`${root}/workspace`, `${root}/home`]);
    if (n) {
      lines.push(`${id}: shared ${n} identical package files (${gb(saved)} GB)`);
      items.push(files(`${n} identical package files`, 'cleaned', 'now one copy on disk', saved));
    }
    step(`Clearing ${id}'s package caches…`);
    await host.run(
      ['docker', 'exec', '-u', 'agent', cid, 'bash', '-lc', CLEAR_CACHES + (full ? `\n${CLEAR_MORE}` : '')],
      long,
    );
    const more = full ? `, downloaded browsers and models too (its storage at ${CACHES_AT} % or more)` : '';
    lines.push(`${id}: package caches cleared${more}`);
    items.push(files('package caches', 'cleaned', `npm, pnpm, pip, uv and build caches${more}`));
  }
  return { lines, freed: Math.max(0, before - used(unit)[0]), items };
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

// On WSL, after a run that freed COMPACT_AFTER or more: trim the system disk, then ask the Windows boot task to compact
// it at [wsl] compact_time, so Windows gets the space back (never a fixed disk). -> a report line, '' when it did not ask.
export async function askCompaction(host: Host, freed: number): Promise<string> {
  const cfg = host.cluster();
  if (freed < COMPACT_AFTER || !cfg.wsl_autostart || cfg.wsl_disk_type === 'fixed' || !onWsl()) return '';
  await host.run(['fstrim', '/'], { timeoutMs: 1_800_000 });
  return writeCompactRequest(freed, 'the cleanup') ? 'asked for a WSL disk compaction' : '';
}

export interface Parts {
  tidy: typeof tidy;
  trim: typeof trim;
  leftovers: typeof leftovers;
  hostAgent?: typeof tidyHostAgent;
  compact?: typeof askCompaction;
}

const PARTS: Parts = { tidy, trim, leftovers, hostAgent: tidyHostAgent, compact: askCompaction };

const AGENTS_AT_ONCE = 2;

// `work` on every item, at most `limit` at a time.
export async function inParallel<T>(all: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < all.length) {
      const item = all[next++] as T;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, all.length) }, lane));
}

// The whole cleanup: every agent tidied, agentlab's leftovers on the host, every disk trimmed, the run recorded, and
// one closing event on the hub's feed (which the storage breakdown watches to know it is out of date).
export async function janitor(
  host: Host,
  dry = false,
  parts = PARTS,
  why = 'by hand',
  step: Step = () => undefined,
): Promise<{ report: string[]; freed: number; items: CleanupItem[] }> {
  const at = Date.now() / 1000;
  const cfg = host.cluster();
  const report: string[] = [];
  const items: CleanupItem[] = [];
  let freed = 0;
  // a real run tidies the agents sharing a disk one after another, so each one's space freed is its own
  const lanes = new Map<string, ClusterJson['agents']>();
  for (const a of cfg.agents) {
    const lane = dry ? a.id : a.storage_unit || a.path;
    lanes.set(lane, [...(lanes.get(lane) ?? []), a]);
  }
  const done = new Map<string, Tidied>();
  await inParallel([...lanes.values()], AGENTS_AT_ONCE, async (agents) => {
    for (const a of agents) done.set(a.id, await parts.tidy(host, a, dry, step));
  });
  for (const a of cfg.agents) {
    const got = done.get(a.id);
    if (!got) continue;
    report.push(...got.lines);
    items.push(...got.items);
    freed += got.freed;
  }
  if (parts.hostAgent) {
    step("Checking the host agent's worktrees and caches…");
    const own = await parts.hostAgent(host, dry);
    const cleaned = own.filter((i) => i.outcome === 'cleaned');
    const bytes = cleaned.reduce((n, i) => n + i.bytes, 0);
    const trees = cleaned.filter((i) => i.kind === 'worktree').length;
    if (cleaned.length) {
      const verb = dry ? 'would remove' : 'removed';
      report.push(`host agent: ${verb} ${trees} worktrees, trimmed ${cleaned.length - trees} caches (${gb(bytes)} GB)`);
    }
    items.push(...own);
    if (!dry) freed += bytes;
  }
  step("Looking for agentlab's leftovers on the host…");
  items.push(...(await parts.leftovers(host, dry)));
  if (!dry) step('Trimming the disk images…');
  for (const line of await parts.trim(host, cfg, dry)) {
    report.push(line);
    items.push({ kind: 'files', agent: '', name: 'disk image', outcome: 'cleaned', why: line, bytes: 0 });
  }
  const leftover = new Set(['container', 'network', 'volume', 'process', 'temp']);
  const removed = items.filter((i) => i.outcome === 'cleaned' && leftover.has(i.kind)).length;
  if (removed) report.push(`${dry ? 'would stop or remove' : 'stopped or removed'} ${removed} leftovers`);
  if (dry) freed = items.reduce((n, i) => n + (i.outcome === 'cleaned' ? i.bytes : 0), 0);
  const compacting = !dry && parts.compact ? await parts.compact(host, freed) : '';
  if (compacting) report.push(compacting);
  record(host.store, { at, took: Math.round(Date.now() / 1000 - at), dry, why, freed, items });
  if (!dry) {
    const title = freed >= 5e7 ? `Cleanup freed ${gb(freed)} GB` : 'Cleanup: nothing to free';
    host.events.record('cleanup', title, report.join(' · ').slice(0, 600));
  }
  return { report, freed, items };
}
