// Merge template changes into companion checkouts only when clean and conflict-free; git runs as the checkout's owner,
// never root (reaching a checkout under the root-only data folder through a bind mount, reachable).
//
// The template is apps/companion with the workspace packages it imports under packages/, and a root package.json that
// makes them one workspace: a checkout is self-contained, so `companion test <name>` runs inside the agent.
import { SafeFolder } from '@agentlab/files/safe';
import { inContainer } from '@agentlab/t3';
import { addProject, startChat } from '@agentlab/t3/host';
import { Effect } from 'effect';
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { withAgentFolder } from './agentfolder.ts';
import type { Cluster, CompanionCfg } from './config.ts';
import * as deploy from './deploy.ts';
import * as render from './render.ts';
import { exec as t3Exec } from './t3.ts';
import {
  AGENT_UID,
  clock,
  Failed,
  isDir,
  isObject,
  isRoot,
  loadObject,
  REPO,
  run,
  say,
  stamp,
  str,
  warn,
  writeJson,
  type Json,
  type Plan,
} from './util.ts';

export type Outcome = 'up-to-date' | 'merged' | 'conflict' | 'skipped' | 'reverted' | 'would-update';

// One companion's template update, as kept in <data>/state/companions-template.json.
export interface Result {
  template_from: string;
  template_to: string;
  result: Outcome;
  detail: string;
  files?: string; // conflict, or the Python files a move to TypeScript left to port; dropped before saving
  python_changes?: string; // the move to TypeScript: the checkout's own Python commits (from..to) for its agent to port
  asked_agent?: string;
  at?: string;
}

export const BRANCH = 'template';
export const APP = join(REPO, 'apps', 'companion');
export const PREBUILT = join(REPO, 'dist', 'companion-template'); // the release build's copy, with its bun.lock
// What of the template a checkout never gets
export const IGNORED = new Set(['node_modules', '.git', 'dist', 'Dockerfile']);
export const START_TIMEOUT_S = 300; // a changed lock means an install before the bot starts
export const SETTLE_S = 20; // running this long after the restart without failing counts as started
export const POLL_S = 3;
export const AUTHOR = ['-c', 'user.name=agentlab', '-c', 'user.email=agentlab@localhost', '-c', 'commit.gpgsign=false'];

function keep(src: string): boolean {
  const name = basename(src);
  return !IGNORED.has(name);
}

export function copyTree(src: string, dst: string): void {
  cpSync(src, dst, { recursive: true, filter: keep, verbatimSymlinks: true });
}

// The @agentlab/* packages a package.json lists, and theirs, in the order found.
function workspaceDeps(manifest: string, seen = new Set<string>()): string[] {
  let pkg: unknown;
  try {
    pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  } catch {
    return [];
  }
  const listed = isObject(pkg) && isObject(pkg['dependencies']) ? Object.keys(pkg['dependencies']) : [];
  for (const dep of listed.filter((d) => d.startsWith('@agentlab/'))) {
    const dir = dep.slice('@agentlab/'.length);
    if (seen.has(dir)) continue;
    seen.add(dir);
    workspaceDeps(join(REPO, 'packages', dir, 'package.json'), seen);
  }
  return [...seen];
}

// The template tree in `dst`: the release's prebuilt copy, else assembled from apps/companion and its packages.
export function writeTemplate(dst: string): void {
  if (isDir(PREBUILT)) {
    copyTree(PREBUILT, dst);
    return;
  }
  assemble(dst);
}

// The release's prebuilt template (the launcher builds it with the release): the assembled tree plus its bun.lock, cut
// from the repo's own lock so it holds the same versions. The companion image installs from this same lock, so a
// checkout that keeps it runs on the image's node_modules.
export function prebuild(dst: string): void {
  rmSync(dst, { recursive: true, force: true });
  assemble(dst);
  cpSync(join(REPO, 'bun.lock'), join(dst, 'bun.lock'));
  const [rc, out] = run([process.execPath, 'install', '--lockfile-only', '--silent'], { check: false, cwd: dst });
  if (rc) throw new Error(`the companion template's bun.lock: ${out.trim().slice(-300)}`);
}

// The test guard the repo's bunfig.toml preloads, and the watch thread it starts: without them no `bun test` runs.
const TEST_GUARD = ['scripts/test-guard.ts', 'scripts/test-watch.ts'];

// apps/companion at the root, the packages it imports under packages/, one workspace with the repo's install and test
// settings.
function assemble(dst: string): void {
  copyTree(APP, dst);
  cpSync(join(REPO, 'bunfig.toml'), join(dst, 'bunfig.toml'));
  for (const f of TEST_GUARD) cpSync(join(REPO, f), join(dst, f));
  for (const dir of workspaceDeps(join(APP, 'package.json')))
    copyTree(join(REPO, 'packages', dir), join(dst, 'packages', dir));
  const manifest = join(dst, 'package.json');
  let pkg: Json = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
    if (isObject(parsed)) pkg = parsed;
  } catch {
    pkg = { name: '@agentlab/companion', private: true, type: 'module' };
  }
  writeFileSync(manifest, `${JSON.stringify({ ...pkg, workspaces: ['packages/*'] }, null, 2)}\n`);
}

export function statePath(cfg: Cluster): string {
  return join(cfg.data, 'state', 'companions-template.json');
}

// The agent's running container, where git runs for its checkout: the agent's git wrote the checkout and may use a
// repository extension the host's older git refuses (relativeWorktrees from git 2.48).
export interface Inside {
  container: string;
  map: (hostPath: string) => string | null; // a host path as the container sees it, null when it doesn't mount it
}

// A temp folder root made for git: `path` is where git reaches it, `here` where root itself writes in it (through the
// open folder above it, so a part of the path swapped for a link since can't send root's writes elsewhere).
export interface Scratch {
  path: string;
  here: string;
  own: () => void; // handed to the checkout's owner, deepest first and never through a link
  drop: () => void; // removed through the open folder above it
}

// git in one companion checkout as its owner (in the agent's container when `inside`); refuses a checkout or .git
// reached through a symlink anywhere below `base` (the agent's folder, or the folder holding it).
export class Checkout {
  readonly path: string;
  readonly uid: number;
  readonly inside: Inside | null;
  private readonly base: string;
  private readonly rel: string;

  constructor(path: string, inside: Inside | null = null, base = dirname(path)) {
    const rel = relative(base, path);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`${path} is not below ${base}`);
    let uid = 0;
    for (const sub of [rel, join(rel, '.git')]) {
      try {
        using folder = new SafeFolder(base, sub);
        if (sub === rel) uid = folder.stat().uid;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOTDIR' && code !== 'ELOOP') throw error;
        throw new NotPlain(`${join(base, sub)} is not a plain folder (a part of it is a link or a file)`);
      }
    }
    this.path = path;
    this.uid = uid;
    this.inside = inside;
    this.base = base;
    this.rel = rel;
  }

  // Root runs this for an owner who isn't root: what root makes for git to use is handed to the owner.
  forOwner(): boolean {
    return isRoot() && this.uid !== 0;
  }

  asOwner(): string[] {
    return this.forOwner() && !this.inside
      ? ['setpriv', `--reuid=${this.uid}`, `--regid=${this.uid}`, '--clear-groups', '--']
      : [];
  }

  git(args: string[], check = true, env: Record<string, string> = {}): [number, string] {
    const own = { HOME: this.path, GIT_CONFIG_NOSYSTEM: '1', ...env };
    if (this.inside) {
      const { container } = this.inside;
      const vars = Object.entries(own).flatMap(([k, v]) => ['-e', `${k}=${v.startsWith('/') ? this.seen(v) : v}`]);
      const cmd = ['docker', 'exec', '-u', `${this.uid}:${this.uid}`, ...vars, container];
      return run([...cmd, 'git', '-C', this.seen(this.path), ...AUTHOR, ...args], { check });
    }
    return run([...this.asOwner(), 'git', '-C', this.path, ...AUTHOR, ...args], {
      check,
      env: { ...process.env, ...own },
    });
  }

  // A host path as git sees it (the container's path for it when inside).
  private seen(path: string): string {
    if (!this.inside) return path;
    const mapped = this.inside.map(path);
    if (mapped === null) throw new Error(`${path} is not mounted in the agent's container`);
    return mapped;
  }

  // A new temp folder git can reach, root's (0700) until `own`: under the checkout's .git when git runs in the container
  // (it mounts only that), else in the host's temp folder.
  // The folder itself is held open from right after it is made, and root writes only through that handle: the agent
  // (who owns .git) may remove it and plant a link by its name, but nothing root writes follows that name.
  scratch(prefix: string): Scratch {
    const parent = this.inside ? new SafeFolder(this.base, join(this.rel, '.git')) : new SafeFolder(tmpdir(), '');
    const name = `${prefix}${randomBytes(6).toString('hex')}`;
    let folder: SafeFolder;
    try {
      mkdirSync(parent.path(name), 0o700);
      folder = parent.folder(name);
    } catch (error) {
      parent.close();
      throw error;
    }
    const st = folder.stat();
    if (st.uid !== (process.getuid?.() ?? 0) || (st.mode & 0o7777) !== 0o700) {
      folder.close();
      parent.close();
      throw new Failed(`${join(this.path, '.git', name)} changed before agentctl could use it; run the update again`);
    }
    return {
      path: join(this.inside ? join(this.path, '.git') : tmpdir(), name),
      here: folder.proc,
      own: () => {
        if (this.forOwner()) folder.chownTree(this.uid);
      },
      drop: () => {
        try {
          for (const e of folder.entries()) folder.removeTree(e.name);
          folder.close();
          if (parent.lstat(name)?.isDirectory()) parent.removeTree(name); // emptied: only its own name, never a link
        } finally {
          folder.close();
          parent.close();
        }
      },
    };
  }

  // Why host git can't read the checkout at all (a repository extension newer than it), or ''.
  unreadable(): string {
    const [rc, out] = this.git(['rev-parse', '--git-dir'], false);
    const m = /unknown repository extensions? found:[^\n]*(?:\n[ \t]+\S[^\n]*)*/i.exec(out); // names one per line
    const what = m?.[0].replace(/\s+/g, ' ').trim();
    return rc && what
      ? `this host's git is too old for the checkout (${what}); it is updated while its agent runs`
      : '';
  }

  rev(ref: string): string {
    const [rc, out] = this.git(['rev-parse', '--verify', '-q', ref], false);
    return rc === 0 ? out.trim() : '';
  }

  has(rev: string, file: string): boolean {
    return this.git(['cat-file', '-e', `${rev}:${file}`], false)[0] === 0;
  }

  root(): string {
    return this.git(['rev-list', '--max-parents=0', 'HEAD'])[1].split(/\s+/).findLast(Boolean) ?? '';
  }

  ensureBranch(): boolean {
    if (this.rev(`refs/heads/${BRANCH}`)) return false;
    this.git(['branch', BRANCH, this.root()]);
    return true;
  }

  // Tree id of the template as git would store it; with `objects`, new objects go only there (dry run).
  snapshotTree(objects?: string): string {
    const tmp = this.scratch('agentlab-template-');
    try {
      host.writeTemplate(join(tmp.here, 'tree'));
      const work = join(tmp.path, 'tree');
      const env: Record<string, string> = { GIT_INDEX_FILE: join(tmp.path, 'index'), GIT_WORK_TREE: work };
      if (objects) {
        env['GIT_OBJECT_DIRECTORY'] = objects;
        env['GIT_ALTERNATE_OBJECT_DIRECTORIES'] = join(this.path, '.git', 'objects');
      }
      tmp.own(); // the owner must be able to read the copy and write the index
      this.git(['add', '-A'], true, env);
      return this.git(['write-tree'], true, env)[1].trim();
    } finally {
      tmp.drop();
    }
  }

  // A new commit on the template branch, without touching HEAD or the working tree.
  commitSnapshot(tree: string, label: string): [string, string] {
    const tip = this.rev(`refs/heads/${BRANCH}`);
    const made = this.git(['commit-tree', tree, '-p', tip, '-m', `agentlab template ${label}`])[1].trim();
    this.git(['update-ref', `refs/heads/${BRANCH}`, made, tip]);
    return [tip, made];
  }

  clean(): boolean {
    return !this.git(['status', '--porcelain', '--untracked-files=no'])[1].trim();
  }

  merging(): boolean {
    return this.rev('MERGE_HEAD') !== '';
  }
}

export class NotPlain extends Error {}

export const VIEWS = '/run/agentlab-template'; // root's, world-traversable: where an owner reaches a checkout

// `path`, or, when root runs git as an owner who can't walk to it (people's folders sit under the root-only <data>),
// a bind mount of it under VIEWS for as long as `fn` takes. git still runs as the owner, never root.
// The mount is of the checkout as opened from `base` part by part (its /proc fd), so a part swapped for a link after
// that check can't make root mount another folder.
export async function reachable<T>(
  path: string,
  uid: number,
  fn: (where: string) => Promise<T>,
  base = dirname(path),
): Promise<T> {
  if (!isRoot() || uid === 0 || reaches(path, uid)) return fn(path);
  using checkout = new SafeFolder(base, relative(base, path));
  mkdirSync(host.views, { recursive: true, mode: 0o755 });
  chmodSync(host.views, 0o755);
  const view = mkdtempSync(join(host.views, 'checkout-'));
  chmodSync(view, 0o755);
  run(['mount', '--bind', checkout.proc, view]);
  try {
    return await fn(view);
  } finally {
    run(['umount', '--lazy', view], { check: false });
    try {
      rmdirSync(view);
    } catch {
      // still busy: the lazy unmount finishes it
    }
  }
}

// The owner can open `path` (every folder above it lets them through).
function reaches(path: string, uid: number): boolean {
  return (
    run(['setpriv', `--reuid=${uid}`, `--regid=${uid}`, '--clear-groups', '--', 'test', '-x', path], {
      check: false,
    })[0] === 0
  );
}

export function version(): string {
  const [rc, out] = run(['git', '-C', REPO, 'describe', '--tags', '--always', '--dirty'], { check: false });
  return rc === 0 && out.trim() ? out.trim() : 'dev';
}

export function short(sha: string): string {
  return sha.slice(0, 7);
}

// The companion's status.json, read without following symlinks; null when unreadable.
export function status(cfg: Cluster, comp: CompanionCfg): Json | null {
  const agent = render.agentOf(cfg, comp);
  try {
    const got = withAgentFolder(`${agent.path}/workspace`, `.companion/${comp.name}`, false, (f) =>
      f.readJson('status.json'),
    );
    return isObject(got) ? got : null;
  } catch {
    return null;
  }
}

// Restart through Docker like the watcher does; false when the companion has no container (never deployed).
export function restart(cfg: Cluster, comp: CompanionCfg): boolean {
  const ids = deploy.containers(cfg, `agentlab-companion-${comp.name}`, undefined, true);
  if (!ids.length) return false;
  run(['docker', 'restart', ...ids], { timeout: 180 });
  return true;
}

// '' once the restarted companion is up (running and staying up, or cleanly 'not configured'), else why not.
export async function cameUp(cfg: Cluster, comp: CompanionCfg, since: number): Promise<string> {
  const deadline = clock.now() + START_TIMEOUT_S;
  let runningSince: number | null = null;
  let last: Json = {};
  while (clock.now() < deadline) {
    const s = status(cfg, comp) ?? {};
    const fresh = Number(s['updated'] ?? 0) >= since;
    const state = fresh ? s['state'] : null;
    last = s;
    if (state === 'failed' || state === 'stopped')
      return typeof s['error'] === 'string' && s['error'] ? s['error'] : `it ${state}`;
    if (state === 'not configured') return '';
    if (state === 'running') {
      runningSince ??= clock.now();
      if (clock.now() - runningSince >= SETTLE_S) return '';
    } else {
      runningSince = null;
    }
    await clock.sleep(POLL_S);
  }
  return `not up after ${START_TIMEOUT_S} s (last state: ${typeof last['state'] === 'string' ? last['state'] : 'unknown'})`;
}

// One companion's update; result: up-to-date, merged, conflict, skipped, reverted or would-update.
export async function updateOne(cfg: Cluster, comp: CompanionCfg, dry = false): Promise<Result> {
  const path = render.companionCheckout(cfg, comp);
  const agentDir = render.agentOf(cfg, comp).path;
  const out: Result = { template_from: '', template_to: '', result: 'skipped', detail: '' };
  let uid: number;
  try {
    uid = new Checkout(path, null, agentDir).uid; // refuses a symlinked checkout before anything is mounted
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...out, detail: 'no checkout yet' };
    if (error instanceof NotPlain) return { ...out, detail: error.message };
    throw error;
  }
  const inside = host.inside(cfg, comp, path);
  if (inside) return update(cfg, comp, new Checkout(path, inside, agentDir), path, out, dry);
  return reachable(
    path,
    uid,
    (where) => {
      const co = new Checkout(where);
      const why = co.unreadable();
      return why ? Promise.resolve({ ...out, detail: why }) : update(cfg, comp, co, path, out, dry);
    },
    agentDir,
  );
}

// The files under `paths` the checkout changed itself, since the template it last took (the seed when it never took
// one); a string when its git can't be read.
export async function ownChanges(cfg: Cluster, comp: CompanionCfg, paths: string[]): Promise<string[] | string> {
  const path = render.companionCheckout(cfg, comp);
  const agentDir = render.agentOf(cfg, comp).path;
  const changed = (co: Checkout): string[] | string => {
    const why = co.inside ? '' : co.unreadable();
    if (why) return why;
    const tip = co.rev(`refs/heads/${BRANCH}`);
    const base = (tip && co.git(['merge-base', 'HEAD', tip], false)[1].trim()) || co.root();
    return co
      .git(['diff', '--name-only', base, 'HEAD', '--', ...paths])[1]
      .split('\n')
      .filter(Boolean);
  };
  let uid: number;
  try {
    uid = new Checkout(path, null, agentDir).uid;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'no checkout yet';
    if (error instanceof NotPlain) return error.message;
    throw error;
  }
  const inside = host.inside(cfg, comp, path);
  if (inside) return changed(new Checkout(path, inside, agentDir));
  return reachable(path, uid, (where) => Promise.resolve(changed(new Checkout(where))), agentDir);
}

// Where the agent's running container mounts each host path: the deepest bind holding it wins; null when none does.
export function mountMap(mounts: unknown): (hostPath: string) => string | null {
  const binds = (Array.isArray(mounts) ? mounts : [])
    .filter(isObject)
    .map((m): [string, string] => [str(m['Source']).replace(/\/+$/, ''), str(m['Destination']).replace(/\/+$/, '')])
    .filter(([s, d]) => s && d)
    .sort((a, b) => b[0].length - a[0].length);
  return (p) => {
    for (const [s, d] of binds) if (p === s || p.startsWith(`${s}/`)) return d + p.slice(s.length);
    return null;
  };
}

// The checkout's agent running, with the checkout mounted: its git runs there; else null (the host's git).
function inAgent(cfg: Cluster, comp: CompanionCfg, path: string): Inside | null {
  const agent = render.agentOf(cfg, comp);
  const container = deploy.containers(cfg, `agentlab-agent-${agent.id}`, 'agent')[0];
  if (!container) return null;
  const [rc, out] = run(['docker', 'inspect', '-f', '{{json .Mounts}}', container], { check: false });
  if (rc) return null;
  let mounts: unknown;
  try {
    mounts = JSON.parse(out);
  } catch {
    return null;
  }
  const map = mountMap(mounts);
  return map(path) === null ? null : { container, map };
}

// updateOne in a checkout its owner can reach (co.path: `path` itself, or a view of it).
async function update(
  cfg: Cluster,
  comp: CompanionCfg,
  co: Checkout,
  path: string,
  out: Result,
  dry: boolean,
): Promise<Result> {
  const name = comp.name;
  if (dry) {
    const objects = co.scratch('agentlab-objects-');
    let tree: string;
    try {
      objects.own();
      tree = co.snapshotTree(objects.path);
    } finally {
      objects.drop();
    }
    const tip = co.rev(`refs/heads/${BRANCH}`) || co.root();
    const behind = co.rev(`${tip}^{tree}`) !== tree || !contains(co, tip);
    return {
      ...out,
      template_from: short(tip),
      result: behind ? 'would-update' : 'up-to-date',
      detail: behind ? 'template changes to merge' : '',
    };
  }
  if (co.ensureBranch()) say(`  ${name}: started its ${BRANCH} branch at the seed commit`);
  const tree = co.snapshotTree();
  let tip = co.rev(`refs/heads/${BRANCH}`);
  if (co.rev(`${tip}^{tree}`) !== tree) {
    let old: string;
    [old, tip] = co.commitSnapshot(tree, host.version());
    say(`  ${name}: template snapshot ${short(old)} -> ${short(tip)}`);
  }
  const frm = co.git(['merge-base', 'HEAD', BRANCH], false)[1].trim() || tip;
  const result: Result = { ...out, template_from: short(frm), template_to: short(tip) };
  if (contains(co, tip)) return { ...result, result: 'up-to-date' };
  if (co.merging()) return { ...result, detail: 'a merge is in progress in the checkout' };
  if (!co.clean()) {
    return {
      ...result,
      detail: 'uncommitted changes in the checkout; merged on a later update once they are committed',
    };
  }
  if (!co.has('HEAD', 'package.json') && co.has(tip, 'package.json'))
    return toTypeScript(cfg, comp, co, path, result, frm, tip);
  const pre = co.rev('HEAD');
  let [rc, text] = co.git(
    ['merge', '--no-ff', '--no-edit', '-m', `chore: merge agentlab template ${short(frm)}..${short(tip)}`, BRANCH],
    false,
  );
  let kept: string[] = [];
  let conflicts: string[] = [];
  if (rc) {
    conflicts = co.git(['diff', '--name-only', '--diff-filter=U'], false)[1].split(/\s+/).filter(Boolean);
    kept = alreadyInTemplate(co, frm, pre, conflicts);
    if (conflicts.length && kept.length === conflicts.length) {
      for (const f of kept) {
        co.git(['checkout', '--theirs', '--', f]);
        co.git(['add', '--', f]);
      }
      [rc, text] = co.git(['commit', '--no-edit'], false);
    }
  }
  if (rc) {
    co.git(['merge', '--abort'], false);
    if (co.rev('HEAD') !== pre || !co.clean()) {
      warn(`${name}: the checkout is not back at ${short(pre)} after aborting the merge; look at ${path}`);
    }
    const files = conflicts.join(', ') || text.slice(-200);
    return { ...result, result: 'conflict', detail: `template update needs merging (conflicts in: ${files})`, files };
  }
  const merged = co.rev('HEAD');
  if (kept.length)
    say(`  ${name}: kept the template version of ${kept.join(', ')} (it already had this checkout's changes)`);
  const since = clock.now();
  if (!host.restart(cfg, comp))
    return { ...result, result: 'merged', detail: `merged as ${short(merged)}; not running, nothing to restart` };
  const why = await cameUp(cfg, comp, since);
  if (!why) return { ...result, result: 'merged', detail: `merged as ${short(merged)}; restarted and running` };
  // Undo exactly the merge made above, never anything the agent committed since.
  if (co.rev('HEAD') === merged && co.rev(`${merged}^1`) === pre) {
    co.git(['reset', '--hard', pre]);
    host.restart(cfg, comp);
    return { ...result, result: 'reverted', detail: `template update reverted: companion failed to start: ${why}` };
  }
  warn(`${name}: failed to start after the template merge but HEAD moved since; left as it is`);
  return {
    ...result,
    result: 'merged',
    detail: `merged as ${short(merged)} but the companion failed to start: ${why}`,
  };
}

// The move from the Python template to the TypeScript one. The companion image runs only TypeScript now, so the
// checkout takes the template's tree whole (as a merge, its history kept) rather than stopping at a conflict; the
// checkout's own Python changes since the template (frm..HEAD) are left for its agent to port, and nothing is reverted,
// since the Python code could not run any more.
async function toTypeScript(
  cfg: Cluster,
  comp: CompanionCfg,
  co: Checkout,
  path: string,
  result: Result,
  frm: string,
  tip: string,
): Promise<Result> {
  const pre = co.rev('HEAD');
  const own = co.git(['diff', '--name-only', frm, pre], false)[1].split('\n').filter(Boolean);
  co.git(['merge', '--no-ff', '--no-commit', '-s', 'ours', BRANCH]);
  co.git(['read-tree', '-u', '--reset', tip]);
  co.git(['commit', '--no-edit', '-m', `chore: agentlab template ${short(frm)}..${short(tip)}, in TypeScript`]);
  const moved = `moved to TypeScript as ${short(co.rev('HEAD'))}`;
  say(`  ${comp.name}: ${moved}`);
  const port = own.length ? { files: own.join(', '), python_changes: `${short(frm)}..${short(pre)}` } : {};
  const left = own.length ? `; its own Python changes (${own.join(', ')}) are its agent's to port` : '';
  const since = clock.now();
  if (!host.restart(cfg, comp))
    return { ...result, ...port, result: 'merged', detail: `${moved}; not running, nothing to restart${left}` };
  const why = await cameUp(cfg, comp, since);
  if (!why) return { ...result, ...port, result: 'merged', detail: `${moved}; restarted and running${left}` };
  warn(`${comp.name}: did not start on the TypeScript template: ${why}; look at ${path}`);
  return { ...result, ...port, result: 'merged', detail: `${moved} but the companion failed to start: ${why}${left}` };
}

// Conflicted files whose template version already holds every change the checkout made since `base`.
function alreadyInTemplate(co: Checkout, base: string, ours: string, files: string[]): string[] {
  const found: string[] = [];
  const tmp = mkdtempSync(join(tmpdir(), 'agentlab-merge-'));
  try {
    for (const f of files) {
      const patch = co.git(['diff', '-U0', '--no-color', base, ours, '--', f], false)[1];
      const [rc, theirs] = co.git(['show', `${BRANCH}:${f}`], false);
      if (!patch || rc) continue;
      const target = join(tmp, 'a', f);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, theirs + (theirs && !theirs.endsWith('\n') ? '\n' : ''));
      writeFileSync(join(tmp, 'patch'), `${patch}\n`);
      // outside any repo, so nothing here runs the agent's code
      const check = run(['git', 'apply', '-R', '--check', '--unidiff-zero', '-p1', '--directory=a', 'patch'], {
        check: false,
        cwd: tmp,
      });
      if (check[0] === 0) found.push(f);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return found;
}

function contains(co: Checkout, rev: string): boolean {
  return co.git(['merge-base', '--is-ancestor', rev, 'HEAD'], false)[0] === 0;
}

export function mergeAsk(name: string, files: string): string {
  return (
    `agentlab's companion template has an update for ${name} that conflicts with your own changes in: ${files}.\n` +
    `Merge it in /workspace/companions/${name}: \`git merge template\`, then resolve each conflict so that your behaviour stays\n` +
    "and every template fix lands too. Where both sides fix the same thing, take the template's version, so later updates\n" +
    `merge cleanly. Then \`companion test ${name}\`, commit, \`companion restart ${name}\`, and check \`companion status ${name}\`\n` +
    `and \`companion logs ${name}\`. If a conflict needs a decision only the person can make, stop and ask them.`
  );
}

export function portAsk(name: string, files: string, changes: string): string {
  return (
    `agentlab's companion template moved from Python to TypeScript, and ${name}'s checkout in /workspace/companions/${name}\n` +
    `now runs the TypeScript one. Your own changes to the Python version are not in it yet: \`git diff ${changes.replace('..', ' ')}\`\n` +
    `shows them (in: ${files}). Port each to the TypeScript code (src/ and packages/) so the companion behaves as it did,\n` +
    `leaving the template's code as it is otherwise. Then \`companion test ${name}\`, commit, \`companion restart ${name}\`, and\n` +
    `check \`companion status ${name}\` and \`companion logs ${name}\`. If a change needs a decision only the person can make, stop\n` +
    'and ask them.'
  );
}

// Start a chat in the companion's agent asking it to merge (or, with `changes`, to port its Python changes to the
// TypeScript template); true once started.
export async function askAgent(cfg: Cluster, comp: CompanionCfg, files: string, changes = ''): Promise<boolean> {
  const agent = render.agentOf(cfg, comp);
  const first = deploy.containers(cfg, `agentlab-agent-${agent.id}`, 'agent')[0];
  if (!first) return false;
  const where = `/workspace/companions/${comp.name}`;
  const t3 = inContainer(first, where, t3Exec);
  // a chat starts in a T3 project, and /workspace itself is none: the checkout is one (already added is fine)
  await Effect.runPromise(Effect.ignore(addProject(t3, `${comp.name} companion`, where)));
  // a project added here has no default model of its own, and T3 then refuses the chat: always name one it has
  const model = chooseModel(t3Json(first, 'settings.json'), t3Json(first, 'model-manifest.json'));
  if (!model) {
    warn(
      `${comp.name}: could not ask the ${agent.id} agent to merge the template: its T3 has no enabled provider with a ` +
        'known model (turn one on in T3 Code settings → Providers)',
    );
    return false;
  }
  const started = startChat(t3, {
    project: where,
    title: changes ? `Port ${comp.name}'s changes to TypeScript` : `Merge the ${comp.name} template update`,
    provider: model[0],
    model: model[1],
    prompt: changes ? portAsk(comp.name, files, changes) : mergeAsk(comp.name, files),
  });
  return Effect.runPromise(
    started.pipe(
      Effect.as(true),
      Effect.catch((e) =>
        Effect.sync(() => {
          warn(
            `${comp.name}: could not ask the ${agent.id} agent to merge the template (on ${model.join(' ')}): ${e.why}`,
          );
          return false;
        }),
      ),
    ),
  );
}

// A file of the agent's T3 (~/.t3/userdata), read as the agent inside its container; {} when it is missing or garbage.
function t3Json(container: string, name: string): Json {
  const [rc, out] = run(['docker', 'exec', '-u', 'agent', container, 'sh', '-c', `cat "$HOME/.t3/userdata/${name}"`], {
    check: false,
    timeout: 30,
  });
  if (rc !== 0) return {};
  try {
    const parsed: unknown = JSON.parse(out);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// T3's built-in provider instances, each named after its driver; settings.json's providerInstances adds or turns off.
const BUILT_IN_INSTANCES = ['claudeAgent', 'codex'];
const CLAUDE = 'claudeAgent';

// The [provider instance, model] a chat started by agentctl runs on, from what the agent's T3 has: its default model
// when that provider is on, else the best Claude model of an enabled Claude instance, else any enabled provider's chat
// model. Providers and models come from T3's settings and its model manifest (what orchestrator_capabilities reads).
export function chooseModel(settings: Json, manifest: Json): [string, string] | null {
  const raw = isObject(settings['providerInstances']) ? settings['providerInstances'] : {};
  const instances = new Map<string, string>(); // enabled instance -> driver
  for (const id of BUILT_IN_INSTANCES) instances.set(id, id);
  for (const [id, v] of Object.entries(raw)) {
    if (!isObject(v)) continue;
    if (v['enabled'] === false) instances.delete(id);
    else instances.set(id, typeof v['driver'] === 'string' && v['driver'] ? v['driver'] : id);
  }
  const m = isObject(manifest['manifest']) ? manifest['manifest'] : {};
  const providers = isObject(m['providers']) ? m['providers'] : {};
  const current = isObject(m['currentModels']) ? m['currentModels'] : {};
  // a driver's models, best first: its chat default, then its current models in the manifest's order
  const modelsOf = (driver: string): string[] => {
    const p = isObject(providers[driver]) ? providers[driver] : {};
    const defaults = isObject(p['defaults']) ? p['defaults'] : {};
    const listed = Array.isArray(current[driver]) ? (current[driver] as unknown[]) : [];
    const known = Array.isArray(p['models']) ? (p['models'] as unknown[]) : [];
    const live = known.filter((x) => isObject(x) && x['status'] === 'current').map((x) => (x as Json)['slug']);
    const all = [defaults['chat'], ...listed, ...live].filter((s): s is string => typeof s === 'string' && s !== '');
    return [...new Set(all)];
  };
  const def = isObject(settings['defaultModelSelection']) ? settings['defaultModelSelection'] : {};
  const [defInstance, defModel] = [def['instanceId'], def['model']];
  if (typeof defInstance === 'string' && instances.has(defInstance) && typeof defModel === 'string' && defModel) {
    return [defInstance, defModel];
  }
  const enabled = [...instances].sort(
    ([a, da], [b, db]) => Number(db === CLAUDE) - Number(da === CLAUDE) || a.localeCompare(b),
  );
  for (const [id, driver] of enabled) {
    const best = modelsOf(driver)[0];
    if (best) return [id, best];
  }
  return null;
}

// What an update reaches outside the checkout; tests replace these.
export const host = { views: VIEWS, writeTemplate, version, restart, askAgent, inside: inAgent };

export async function updateAll(cfg: Cluster, plan: Plan): Promise<Record<string, Result>> {
  const results: Record<string, Result> = {};
  const before = plan.dry ? {} : loadObject(statePath(cfg));
  for (const comp of cfg.companions) {
    let r: Result;
    try {
      r = await updateOne(cfg, comp, plan.dry);
    } catch (error) {
      r = {
        template_from: '',
        template_to: '',
        result: 'skipped',
        detail: `error: ${(error as Error).message}`.slice(-300),
      };
    }
    results[comp.name] = r;
    if (plan.dry) {
      if (r.result === 'would-update') await plan.do(`merge the template into ${comp.name} (from ${r.template_from})`);
      continue;
    }
    if (r.result === 'conflict') {
      // once per template version: the agent owns the checkout, so it does the merge
      const prior = before[comp.name];
      let asked = isObject(prior) && typeof prior['asked_agent'] === 'string' ? prior['asked_agent'] : undefined;
      if (asked !== r.template_to && (await host.askAgent(cfg, comp, r.files || 'see git status')))
        asked = r.template_to;
      if (asked === r.template_to) {
        r.asked_agent = asked;
        r.detail += `; its agent was asked to merge it (${render.agentOf(cfg, comp).id})`;
      }
    }
    const port = r.result === 'merged' ? r.python_changes : undefined;
    if (port && r.files && (await host.askAgent(cfg, comp, r.files, port))) {
      r.asked_agent = r.template_to;
      r.detail += `; its agent was asked to port them (${render.agentOf(cfg, comp).id})`;
    }
    delete r.files;
    r.at = stamp();
    if (r.result !== 'up-to-date') say(`  ${comp.name}: template ${r.result}${r.detail ? `: ${r.detail}` : ''}`);
  }
  if (!plan.dry) save(cfg, results);
  return results;
}

function save(cfg: Cluster, results: Record<string, Result>): void {
  mkdirSync(dirname(statePath(cfg)), { recursive: true });
  writeJson(statePath(cfg), results, 2);
  const companions = join(cfg.data, 'companions');
  for (const [name, r] of Object.entries(results)) {
    if (!isDir(join(companions, name))) continue;
    // the companion writes its own folder: open it without following a link planted there
    try {
      withAgentFolder(companions, name, false, (f) => {
        f.write('template.json', JSON.stringify(r, null, 2), isRoot() ? AGENT_UID : (process.getuid?.() ?? AGENT_UID));
      });
    } catch {
      // its folder went away meanwhile
    }
  }
}

// Short status lines for companions whose template isn't simply up to date.
export function summary(cfg: Cluster): string[] {
  const out: string[] = [];
  for (const [name, r] of Object.entries(loadObject(statePath(cfg)))) {
    if (!isObject(r) || r['result'] === undefined || r['result'] === 'up-to-date') continue;
    const detail = typeof r['detail'] === 'string' && r['detail'] ? ` (${r['detail']})` : '';
    out.push(`${name}: template ${str(r['result'])} ${str(r['template_from'])}..${str(r['template_to'])}${detail}`);
  }
  return out;
}
