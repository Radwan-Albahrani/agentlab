// The daily `deps-upgrade` job: our dependencies, Bun and the third-party pins in versions.json (the stacks' images,
// the agent image's base and tools) moved to their newest versions past the grace period. Every run starts from
// origin/main as it is now plus the accepted overlay (the base), so a fix on main counts at once, never from the
// deployed release. Only a quick check runs here (install and typecheck, capped); the set is then pushed as a deps/*
// branch on the base and CI decides, running only the jobs the change can affect (scripts/ci/affected.ts). A red run
// is attributed before anything is held (machine.ts, attribute.ts): a failure that is not the upgrade's is a flake,
// recorded and shown once, and the upgrade is taken. What passes is kept as the accepted overlay the next `agentctl
// update` builds a release from. A held upgrade (held.json, with the check or CI job that failed, its run and its
// lines) is tried again once main moves on or a newer version appears. The run is a machine saved in run.json; a job
// started while a run is in flight joins it instead of starting another.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { writeJsonAtomic } from '@agentlab/files';
import { replaceFile } from '@agentlab/files/safe';
import { firstError } from '@agentlab/releases';
import type { Host } from '../context.ts';
import type { Ran } from '../run.ts';
import { attribute } from './attribute.ts';
import { problems, type Ci, type CiStatus } from './ci.ts';
import {
  begin,
  FINAL,
  MAX_ALONE,
  move,
  redJobs,
  restore,
  RUN_MAX_MS,
  save,
  stateOf,
  WAITING,
  type Flake,
  type RunEvent,
  type RunSnapshot,
  type SavedRun,
} from './machine.ts';
import { buildCandidate, bunCandidate, imageCandidate, npmCandidate, type Sources } from './sources.ts';

export interface DepsEnv {
  release: string; // the current release folder: the launcher's overlay.ts and Bun's release key come from it
  dir: string; // <data>/state/deps: overlay, held.json, status.json, run.json, the base, scratch, candidate Buns
  sources: Sources;
  bun: string; // the Bun running now
  ci: Ci | string; // how sets are pushed and decided, or why they can't be (no sign-in to push with)
  job?: string; // the job driving the run now: a job started while another's run is in flight joins it
  now?: () => number; // epoch ms
  step?: (text: string) => void; // what it is doing now, for the job's log
}

export const CI_POLL_MS = 2 * 60_000;
export const CI_TIMEOUT_MS = 2 * 3600_000; // a CI run that hasn't finished by then: its set waits for the next run
export const LEASE_GRACE_MS = 3600_000; // a job waiting on CI owns the run until its wait ends, plus this

const named = (set: readonly Candidate[]): string => set.map((c) => `${c.name} ${c.to}`).join(', ');

export interface Candidate {
  kind: 'npm' | 'bun' | 'image' | 'build';
  name: string;
  from: string;
  to: string;
}

export interface Held {
  version: string;
  check: string; // which check failed: download, install, typecheck, ci
  log: string; // its last lines (for ci: why it is the upgrade's, the run, the failed job and its errors)
  at: number; // epoch ms
  checks: number; // the CHECKS it failed
  main?: string; // the commit of main it failed on: a newer one (a fix may be in it) tries it again
  url?: string; // the CI run that failed it
}

// Raised when the checks themselves change, so what only the old checks held back is tried again (2: the sandbox could
// not reach the scratch copy; 3: CI decides; 4: a red base no longer holds anything; 5: runs start from main, CI runs
// only what a change affects and a red job is attributed before anything is held).
export const CHECKS = 5;

type Outcome = { ok: true } | { ok: false; check: string; log: string };

const key = (c: Candidate): string => `${c.kind}:${c.name}`;
const tail = (text: string): string => text.trim().split('\n').slice(-80).join('\n');

// versions.json: {images: {name: image reference}, builds: {name: version}}.
export interface Versions {
  images: Record<string, string>;
  builds: Record<string, string>;
}

// The workspace's manifests, relative to its root.
export function manifests(root: string): string[] {
  const out = ['package.json'];
  for (const top of ['packages', 'apps']) {
    let names: string[] = [];
    try {
      names = readdirSync(join(root, top)).sort();
    } catch {
      continue;
    }
    for (const n of names) if (existsSync(join(root, top, n, 'package.json'))) out.push(`${top}/${n}/package.json`);
  }
  return out;
}

type Manifest = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } & Record<
  string,
  unknown
>;

function readManifest(path: string): Manifest {
  return JSON.parse(readFileSync(path, 'utf8')) as Manifest;
}

// {package: the version it is pinned at} across the workspace (the highest, if two manifests differ); workspace links
// and ranges are not ours to move.
export function pinned(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of manifests(root)) {
    const m = readManifest(join(root, rel));
    for (const [name, version] of Object.entries({ ...m.dependencies, ...m.devDependencies })) {
      if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) continue;
      const known = out.get(name);
      if (known === undefined || Bun.semver.order(version, known) > 0) out.set(name, version);
    }
  }
  return out;
}

export function versionsOf(root: string): Versions {
  const path = join(root, 'versions.json');
  if (!existsSync(path)) return { images: {}, builds: {} };
  const got = JSON.parse(readFileSync(path, 'utf8')) as Partial<Versions>;
  return { images: got.images ?? {}, builds: got.builds ?? {} };
}

export function bunVersionOf(root: string): string {
  return readFileSync(join(root, '.bun-version'), 'utf8').trim();
}

// Where the run's base is checked out: main with the accepted overlay applied.
export const baseTree = (env: DepsEnv): string => join(env.dir, 'base');

// Every upgrade there is past the base, minus the ones held at that very version on this very commit of main.
export async function candidates(
  host: Host,
  env: DepsEnv,
  held: Record<string, Held>,
  main: string,
): Promise<Candidate[]> {
  const root = baseTree(env);
  const out: Candidate[] = [];
  const offer = (c: Candidate): void => {
    const h = held[key(c)];
    if (h?.version !== c.to || h.main !== main) out.push(c);
  };
  for (const [name, from] of pinned(root)) {
    try {
      const to = await npmCandidate(env.sources, name, from);
      if (to) offer({ kind: 'npm', name, from, to });
    } catch (error) {
      host.log.warn(`deps: ${name}: ${String(error)}`);
    }
  }
  try {
    const from = bunVersionOf(root);
    const to = await bunCandidate(env.sources, from);
    if (to) offer({ kind: 'bun', name: 'bun', from, to });
  } catch (error) {
    host.log.warn(`deps: bun: ${String(error)}`);
  }
  const pins = versionsOf(root);
  const lookups: [Candidate['kind'], Record<string, string>, typeof imageCandidate][] = [
    ['image', pins.images, imageCandidate],
    ['build', pins.builds, buildCandidate],
  ];
  for (const [kind, table, find] of lookups) {
    for (const [name, from] of Object.entries(table)) {
      try {
        const to = await find(env.sources, name, from);
        if (to) offer({ kind, name, from, to });
      } catch (error) {
        host.log.warn(`deps: ${name}: ${String(error)}`);
      }
    }
  }
  return out;
}

// The base copied into the scratch folder (no node_modules) with `set` applied.
export function prepare(env: DepsEnv, set: readonly Candidate[]): string {
  const scratch = join(env.dir, 'scratch');
  rmSync(scratch, { recursive: true, force: true });
  cpSync(baseTree(env), scratch, {
    recursive: true,
    filter: (src) => !src.split('/').includes('node_modules'),
  });
  const npm = new Map(set.filter((c) => c.kind === 'npm').map((c) => [c.name, c.to]));
  for (const rel of manifests(scratch)) {
    const path = join(scratch, rel);
    const m = readManifest(path);
    let changed = false;
    for (const field of ['dependencies', 'devDependencies'] as const) {
      const deps = m[field];
      if (!deps) continue;
      for (const name of Object.keys(deps)) {
        const to = npm.get(name);
        if (to !== undefined && deps[name] !== to) {
          deps[name] = to;
          changed = true;
        }
      }
    }
    if (changed) writeFileSync(path, `${JSON.stringify(m, null, 2)}\n`);
  }
  const pins = versionsOf(scratch);
  let pinsChanged = false;
  for (const c of set) {
    if (c.kind === 'bun') writeFileSync(join(scratch, '.bun-version'), `${c.to}\n`);
    if (c.kind === 'image' || c.kind === 'build') {
      (c.kind === 'image' ? pins.images : pins.builds)[c.name] = c.to;
      pinsChanged = true;
    }
  }
  if (pinsChanged) writeFileSync(join(scratch, 'versions.json'), `${JSON.stringify(pins, null, 2)}\n`);
  return scratch;
}

// A candidate Bun, downloaded from its GitHub release, its checksum list's signature checked with the release key the
// repo ships, then its zip's checksum; unpacked beside the others. Throws why it can't be used.
export async function fetchBun(host: Host, env: DepsEnv, version: string): Promise<string> {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x64';
  const dest = join(env.dir, 'bun', version);
  const binary = join(dest, `bun-linux-${arch}`, 'bun');
  if (existsSync(binary)) return binary;
  const key = join(env.release, 'cli', 'bun-release-key.asc');
  if (!existsSync(key)) throw new Error('no Bun release key in the release (cli/bun-release-key.asc)');
  const base = `https://github.com/oven-sh/bun/releases/download/bun-v${version}`;
  const zip = `bun-linux-${arch}.zip`;
  const tmp = join(env.dir, 'bun', `.${version}.download`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  // the .asc is the checksum list signed in clear text: the sums are read from what gpg verified, never a loose copy
  for (const name of [zip, 'SHASUMS256.txt.asc']) {
    const res = await env.sources.fetch(`${base}/${name}`);
    if (!res.ok) throw new Error(`${name}: ${res.status}`);
    writeFileSync(join(tmp, name), new Uint8Array(await res.arrayBuffer()));
  }
  const gnupg = join(tmp, 'gnupg');
  mkdirSync(gnupg, { mode: 0o700 });
  const imported = await host.run(['gpg', '--homedir', gnupg, '--batch', '--import', key]);
  if (imported.code !== 0) throw new Error(`gpg could not read the release key: ${imported.out.slice(-200)}`);
  const verified = await host.run([
    'gpg',
    '--homedir',
    gnupg,
    '--batch',
    '--output',
    join(tmp, 'SHASUMS256.txt'),
    '--decrypt',
    join(tmp, 'SHASUMS256.txt.asc'),
  ]);
  if (verified.code !== 0)
    throw new Error(`the checksum list's signature does not verify: ${verified.out.slice(-200)}`);
  const sums = readFileSync(join(tmp, 'SHASUMS256.txt'), 'utf8');
  const want = sums
    .split('\n')
    .find((l) => l.trim().endsWith(zip))
    ?.split(/\s+/)[0];
  const got = createHash('sha256')
    .update(readFileSync(join(tmp, zip)))
    .digest('hex');
  if (!want || want !== got) throw new Error(`${zip}: checksum mismatch`);
  const unpacked = await host.run(['unzip', '-o', '-q', join(tmp, zip), '-d', tmp]);
  if (unpacked.code !== 0) throw new Error(`unzip: ${unpacked.out.slice(-200)}`);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  replaceFile(tmp, dest);
  return binary;
}

// Where the sandbox sees the scratch copy and the Bun it runs: bound there, as the dynamic user can't pass through the
// root-only state folder they live in.
export const SANDBOX_SCRATCH = '/run/deps-check';
export const SANDBOX_BUN = '/run/deps-bun';

// A check is a guest on the host: in the agents' pool, capped, never swapping it out, and stopped when it runs long
// (an uncapped `bun test` once took 28 GB and froze it; the suites run on CI now).
export const LIMITS = ['MemoryHigh=2560M', 'MemoryMax=3G', 'MemorySwapMax=0', 'CPUWeight=20'];
export const SANDBOX_LIMITS = ['Slice=agentlab.slice', ...LIMITS, 'RuntimeMaxSec=900'];
export const INSTALL_S = 1800;

// The install, which needs the network: capped as a scope of its own in the agents' pool.
export function capped(argv: readonly string[], seconds = INSTALL_S): string[] {
  return [
    'systemd-run',
    '--quiet',
    '--scope',
    '--collect',
    '--slice=agentlab.slice',
    ...[...LIMITS, `RuntimeMaxSec=${seconds}`].flatMap((p) => ['-p', p]),
    ...argv,
  ];
}

// A check in a sandbox: no network, no write outside the scratch copy, a user of its own, a memory cap. `bun` (on
// PATH too, for the scripts that call it) and `cwd` (relative to the scratch copy) as the sandbox sees them.
export function sandboxed(scratch: string, bun: string, cwd: string, args: readonly string[]): string[] {
  return [
    'systemd-run',
    '--wait',
    '--pipe',
    '--collect',
    '-p',
    'DynamicUser=yes',
    '-p',
    'UMask=0000', // each check runs as another user, and the next one writes where it wrote
    '-p',
    'PrivateNetwork=yes',
    '-p',
    'ProtectSystem=strict',
    '-p',
    'ProtectHome=yes',
    '-p',
    'PrivateTmp=yes',
    ...SANDBOX_LIMITS.flatMap((p) => ['-p', p]),
    '-p',
    `BindPaths=${scratch}:${SANDBOX_SCRATCH}`,
    '-p',
    `BindReadOnlyPaths=${dirname(bun)}:${SANDBOX_BUN}`,
    '-p',
    `WorkingDirectory=${join(SANDBOX_SCRATCH, cwd)}`,
    '-E',
    'HOME=/tmp',
    '-E',
    `PATH=${SANDBOX_BUN}:/usr/local/bin:/usr/bin:/bin`,
    // systemd-run looks the program up outside the sandbox, where the bound path isn't
    '/usr/bin/env',
    join(SANDBOX_BUN, basename(bun)),
    ...args,
  ];
}

// What is checked here before CI: the workspace's packages and Bun (they need an install and a typecheck). Every
// candidate goes to CI, whose image builds check the pins; the registry has the tag (sources.ts), and after the
// deploy agentctl's rollout and update roll a bad pin back and hold it.
export const checked = (c: Candidate): boolean => c.kind === 'npm' || c.kind === 'bun';

// What a failed command said, or that it said nothing.
export function why(ran: Ran): string {
  return tail(ran.out) || `exited with code ${ran.code} and printed nothing`;
}

// The scratch copy with `set` applied and, when the workspace's packages or Bun moved, the quick check: installed
// (with network, capped) and typechecked in the sandbox. The first failure says which and how it ended.
export async function tryOut(host: Host, env: DepsEnv, set: readonly Candidate[]): Promise<Outcome> {
  const bunUp = set.find((c) => c.kind === 'bun');
  let bun = env.bun;
  if (bunUp) {
    try {
      bun = await fetchBun(host, env, bunUp.to);
    } catch (error) {
      return { ok: false, check: 'download', log: String(error) };
    }
  }
  const scratch = prepare(env, set);
  if (!set.some(checked)) return { ok: true };
  const install = await host.run(capped([bun, 'install']), { cwd: scratch, timeoutMs: (INSTALL_S + 60) * 1000 });
  if (install.code !== 0) return { ok: false, check: 'install', log: why(install) };
  await host.run(['chmod', '-R', 'a+rwX', scratch]); // the sandbox's user is none of ours
  const typed = await host.run(sandboxed(scratch, bun, '.', ['run', 'typecheck']), {
    cwd: scratch,
    timeoutMs: 960_000,
  });
  if (typed.code !== 0) {
    const found = problems(typed.out);
    const said = found.length
      ? `${found.length} code change${found.length === 1 ? '' : 's'} needed:\n${found.slice(0, 20).join('\n')}\n\n`
      : '';
    return { ok: false, check: 'typecheck', log: `${said}${why(typed)}` };
  }
  return { ok: true };
}

// A tree's dependency files, relative to its root: what a deps branch commits and the overlay holds.
export function depFiles(root: string): string[] {
  return [
    ...manifests(root),
    'bun.lock',
    '.bun-version',
    ...(existsSync(join(root, 'versions.json')) ? ['versions.json'] : []),
  ];
}

export function copyDepFiles(from: string, to: string): void {
  rmSync(to, { recursive: true, force: true });
  for (const rel of depFiles(from)) {
    mkdirSync(dirname(join(to, rel)), { recursive: true });
    cpSync(join(from, rel), join(to, rel));
  }
}

// Main's own dependency files, kept in BASE by the launcher's overlay.ts when it applied the overlay to the base.
export const BASE = '.deps-base';

export function commitFiles(env: DepsEnv): string {
  const kept = join(baseTree(env), BASE);
  return existsSync(kept) ? kept : baseTree(env);
}

// The dependency files CI passed become the accepted overlay (the one before it kept for a rollback). It lists all
// they differ from main's own by, so upgrades accepted before (carried in the base) stay in it.
export function accept(env: DepsEnv, passing: string): void {
  const next = join(env.dir, 'overlay.new');
  copyDepFiles(passing, next);
  const base = commitFiles(env);
  const baseLock = createHash('sha256')
    .update(readFileSync(join(base, 'bun.lock')))
    .digest('hex');
  const was = versionsOf(base);
  const now = versionsOf(passing);
  const moved = (from: Record<string, string>, to: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(to).filter(([name, v]) => from[name] !== v));
  const pinnedBefore = pinned(base);
  const bun = bunVersionOf(passing);
  // what agentctl needs to build a release from it: the versions, and main's lock they were tried against
  writeJsonAtomic(join(next, 'overlay.json'), {
    at: Date.now(),
    baseLock,
    npm: Object.fromEntries([...pinned(passing)].filter(([name, v]) => pinnedBefore.get(name) !== v)),
    bun: bun === bunVersionOf(base) ? null : bun,
    images: moved(was.images, now.images),
    builds: moved(was.builds, now.builds),
  });
  const current = join(env.dir, 'overlay');
  const previous = join(env.dir, 'overlay.prev');
  if (existsSync(current)) {
    rmSync(previous, { recursive: true, force: true });
    replaceFile(current, previous);
  }
  replaceFile(next, current);
}

// The holds the current checks made; older ones are dropped, so their versions are tried again.
export function readHeld(env: DepsEnv): Record<string, Held> {
  let all: Record<string, Held>;
  try {
    all = JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;
  } catch {
    return {};
  }
  return Object.fromEntries(Object.entries(all).filter(([, h]) => h.checks === CHECKS));
}

export interface Report {
  upgraded: Candidate[];
  held: (Candidate & { check: string })[];
  deferred: Candidate[]; // past the cap on tries alone or the run's time: tried at the next run
  flakes: Flake[]; // CI failures that were not an upgrade's: bugs to fix
}

// Where a call left the run: waiting (for CI, or to push again) until `until`, ended with its report, or joined to
// the run another job drives.
export type Advanced = { wait: { until: number; why: string } } | { report: Report } | { joined: string };

const RUN = 'run.json';
const LEASE = 'lease.json';
const LOCK = 'run.lock';
// the base, the copy under check, what was pushed, what CI passed last, the base's files for a control, the overlay's
const WORK = ['base', 'scratch', 'tried', 'passing', 'control', 'based'] as const;

export function branchName(at: number, set: readonly Candidate[]): string {
  const hash = createHash('sha256').update(named(set)).digest('hex').slice(0, 8);
  return `deps/${new Date(at).toISOString().slice(0, 10)}-${hash}`;
}

async function dropBranch(host: Host, env: DepsEnv, branch: string): Promise<void> {
  if (!branch || typeof env.ci === 'string') return;
  try {
    await env.ci.remove(branch);
  } catch (error) {
    host.log.warn(`deps: could not delete the branch ${branch}: ${(error as Error).message}`);
  }
}

// The run saved in run.json, when there is one to carry on (a deploy or restart meanwhile changes nothing: it is
// pinned to the main it started from); one that can't be read starts over.
function savedRun(host: Host, env: DepsEnv): RunSnapshot | undefined {
  let saved: SavedRun;
  try {
    saved = JSON.parse(readFileSync(join(env.dir, RUN), 'utf8')) as SavedRun;
  } catch {
    return undefined;
  }
  try {
    const snapshot = restore(saved);
    return FINAL.includes(stateOf(snapshot)) ? undefined : snapshot;
  } catch (error) {
    host.log.warn(`deps: ${(error as Error).message}: starting over`);
    return undefined;
  }
}

// One process moves the run at a time: run.lock holds its pid (a lock whose process is gone is taken over). Returns
// the release, or undefined when another process holds it.
function lock(env: DepsEnv): (() => void) | undefined {
  const path = join(env.dir, LOCK);
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      writeFileSync(path, String(process.pid), { flag: 'wx' });
      return () => {
        rmSync(path, { force: true });
      };
    } catch {
      const pid = Number(readFileSync(path, 'utf8').trim());
      try {
        if (pid > 0) process.kill(pid, 0);
        if (pid > 0 && pid !== process.pid) return undefined;
      } catch {
        // its process is gone
      }
      rmSync(path, { force: true });
    }
  }
  return undefined;
}

interface Lease {
  job: string;
  until: number; // epoch ms
}

function readLease(env: DepsEnv): Lease | undefined {
  try {
    return JSON.parse(readFileSync(join(env.dir, LEASE), 'utf8')) as Lease;
  } catch {
    return undefined;
  }
}

// A run that ended: its holds into held.json, what it took cleared from it, status.json (the hub's one card for the
// run) and one event written.
function finish(host: Host, env: DepsEnv, snapshot: RunSnapshot, at: number): Report {
  const c = snapshot.context;
  const state = stateOf(snapshot);
  const held = readHeld(env);
  for (const h of c.held) {
    held[key(h.candidate)] = {
      version: h.candidate.to,
      check: h.check,
      log: h.log,
      at,
      checks: CHECKS,
      main: c.main,
      ...(h.url ? { url: h.url } : {}),
    };
  }
  const report: Report = {
    upgraded: state === 'done' ? c.passed : [],
    held: c.held.map((h) => ({ ...h.candidate, check: h.check })),
    deferred: c.deferred,
    flakes: c.flakes,
  };
  for (const u of report.upgraded) delete held[key(u)];
  writeJsonAtomic(join(env.dir, 'held.json'), held);
  writeJsonAtomic(join(env.dir, 'status.json'), {
    at,
    state,
    main: c.main,
    upgraded: report.upgraded,
    held: c.held.map((h) => ({ ...h.candidate, check: h.check, why: firstError(h.check, h.log), url: h.url })),
    deferred: report.deferred,
    flakes: report.flakes.map((f) => ({ job: f.job, url: f.url, kind: f.kind })),
    notes: c.notes,
    heldTotal: Object.keys(held).length,
    ...(c.error ? { error: c.error } : {}),
  });
  for (const d of WORK) rmSync(join(env.dir, d), { recursive: true, force: true });
  rmSync(join(env.dir, RUN), { force: true });
  rmSync(join(env.dir, LEASE), { force: true });
  if (state !== 'done') {
    host.store.event('deps', 'Dependency run failed', c.error, false);
    return report;
  }
  host.store.event('deps', depsTitle(report), depsDetail(report, c.notes), true);
  return report;
}

// The base for main: its tree checked out with the accepted overlay applied by the release's own overlay.ts (the
// launcher's, so a run tries exactly what a release would build), main's own files kept in BASE.
async function buildBase(host: Host, env: DepsEnv, ci: Ci, main: string): Promise<void> {
  const tree = baseTree(env);
  rmSync(tree, { recursive: true, force: true });
  mkdirSync(tree, { recursive: true });
  await ci.checkout(main, tree);
  const overlay = join(env.dir, 'overlay');
  if (!existsSync(join(overlay, 'overlay.json'))) return;
  const script = join(env.release, 'apps', 'agentctl', 'src', 'overlay.ts');
  const ran = await host.run([env.bun, script, tree, overlay]);
  if (ran.code !== 0) throw new Error(`the accepted upgrades could not be applied to main: ${why(ran)}`);
  for (const l of ran.out.split('\n').filter((x) => x.includes('deps:'))) host.log.info(l.trim());
}

// The base as a commit: main itself when the overlay changes none of its dependency files, else one signed commit on
// main with them. Every branch of the run sits on it, so a candidate's own commit holds only its change.
async function baseCommit(env: DepsEnv, ci: Ci, main: string): Promise<string> {
  const tree = baseTree(env);
  const own = join(tree, BASE);
  if (!existsSync(own)) return main;
  const same = (rel: string): boolean =>
    existsSync(join(own, rel)) && readFileSync(join(own, rel)).equals(readFileSync(join(tree, rel)));
  if (depFiles(tree).every(same)) return main;
  copyDepFiles(tree, join(env.dir, 'based'));
  return ci.commit(join(env.dir, 'based'), main, 'build(deps): the accepted upgrades, on main');
}

// Commits `files` on the base and pushes them as `branch`.
async function pushFiles(
  ci: Ci,
  base: string,
  files: string,
  branch: string,
  message: string,
): Promise<{ ok: true; sha: string } | { ok: false; reason: string }> {
  let sha: string;
  try {
    sha = await ci.commit(files, base, message);
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
  const pushed = await ci.push(sha, branch);
  return pushed.ok ? { ok: true, sha } : pushed;
}

const jobTrailers = (jobs: readonly string[]): string => jobs.map((j) => `CI-Job: ${j}`).join('\n');

// Moves the run on from where run.json left it, until it waits or ends: main and the base, found, checked here,
// pushed, decided by CI, attributed, bisected, taken. A job calls it again when its wait is over; a job started while
// another one's run is in flight joins it. A run that could not push throws.
export async function depsUpgrade(host: Host, env: DepsEnv): Promise<Advanced> {
  mkdirSync(env.dir, { recursive: true });
  const now = env.now ?? Date.now;
  const release = lock(env);
  if (!release) return { joined: 'another process moving the run now' };
  try {
    const saved = savedRun(host, env);
    const lease = readLease(env);
    const me = env.job ?? '';
    if (saved && lease && lease.job !== me && lease.until > now()) return { joined: lease.job || 'a run by hand' };
    const got = await advance(host, env, saved ?? begin(now()));
    if ('wait' in got) writeJsonAtomic(join(env.dir, LEASE), { job: me, until: got.wait.until + LEASE_GRACE_MS });
    return got;
  } finally {
    release();
  }
}

async function advance(host: Host, env: DepsEnv, from: RunSnapshot): Promise<Advanced> {
  const now = env.now ?? Date.now;
  const step = env.step ?? ((): void => undefined);
  let snapshot = from;
  const send = (event: RunEvent): void => {
    snapshot = move(snapshot, event);
    writeJsonAtomic(join(env.dir, RUN), save(snapshot));
  };
  const work = (d: (typeof WORK)[number]): string => join(env.dir, d);
  const ci = (): Ci => {
    if (typeof env.ci === 'string') throw new Error(env.ci);
    return env.ci;
  };
  // the base tree went missing (a cleanup): checked out again for the same main, the overlay is unchanged mid-run
  const ensureBase = async (): Promise<void> => {
    if (!existsSync(baseTree(env))) await buildBase(host, env, ci(), snapshot.context.main);
  };
  for (;;) {
    const c = snapshot.context;
    const state = stateOf(snapshot);
    if (WAITING.includes(state) && now() - c.startedAt >= RUN_MAX_MS) {
      for (const b of [c.branch, c.rerun?.branch ?? '', c.control?.branch ?? '']) await dropBranch(host, env, b);
      send({ type: 'deadline', reason: `the run reached its ${RUN_MAX_MS / 3600_000} h` });
      continue;
    }
    switch (state) {
      case 'finding': {
        if (typeof env.ci === 'string') {
          send({ type: 'unreachable', reason: env.ci });
          break;
        }
        step('Fetching main and applying the accepted upgrades to it');
        let main: string;
        let base: string;
        try {
          main = await env.ci.main();
          await buildBase(host, env, env.ci, main);
          base = await baseCommit(env, env.ci, main);
        } catch (error) {
          send({ type: 'unreachable', reason: (error as Error).message });
          break;
        }
        step(`Looking for newer versions (at least 7 days old) on main ${main.slice(0, 7)}`);
        const all = await candidates(host, env, readHeld(env), main);
        step(all.length ? `Found ${all.length}: ${named(all)}` : 'Nothing newer to try');
        send({ type: 'found', main, base, candidates: all });
        break;
      }
      case 'checking': {
        step(
          c.phase === 'together'
            ? `Checking ${named(c.trying)} together: install and typecheck here, then CI`
            : `Trying ${named(c.alone ? [c.alone] : [])} alone (${c.tries} of at most ${MAX_ALONE})`,
        );
        await ensureBase();
        const outcome = await tryOut(host, env, c.trying);
        if (outcome.ok) {
          copyDepFiles(work('scratch'), work('tried'));
          send({ type: 'local_ok' });
        } else {
          step(`It failed the ${outcome.check} check here`);
          send({ type: 'local_failed', check: outcome.check, log: outcome.log });
        }
        break;
      }
      case 'pushing': {
        const at = now();
        const branch = branchName(at, c.trying);
        step(`Pushing ${branch} for CI`);
        const pushed = await pushFiles(ci(), c.base, work('tried'), branch, `build(deps): ${named(c.trying)}`);
        send(
          pushed.ok
            ? { type: 'pushed', branch, sha: pushed.sha, at }
            : { type: 'push_failed', reason: pushed.reason, retryable: true, at },
        );
        break;
      }
      case 'attributing': {
        const at = now();
        const red = redJobs(c.failure?.jobs ?? []);
        const suspects = c.phase === 'alone' && c.alone ? [c.alone] : c.trying;
        step(`CI failed ${red.join(', ')}: running it again with and without ${named(suspects)}, on the same main`);
        await ensureBase();
        copyDepFiles(baseTree(env), work('control'));
        const trailers = jobTrailers(red);
        // the control sits on the rerun, its diff the upgrade undone: CI selects from that diff what the candidate ran
        const rerun = await pushFiles(
          ci(),
          c.base,
          work('tried'),
          `${c.branch}-rerun`,
          `build(deps): ${named(c.trying)}, its red jobs again\n\n${trailers}`,
        );
        const control = rerun.ok
          ? await pushFiles(
              ci(),
              rerun.sha,
              work('control'),
              `${c.branch}-control`,
              `build(deps): the base without ${named(suspects)}\n\n${trailers}`,
            )
          : rerun;
        send(
          rerun.ok && control.ok
            ? {
                type: 'reruns_pushed',
                rerun: { branch: `${c.branch}-rerun`, sha: rerun.sha },
                control: { branch: `${c.branch}-control`, sha: control.sha },
                at,
              }
            : { type: 'push_failed', reason: control.ok ? '' : control.reason, retryable: true, at },
        );
        break;
      }
      case 'push_failed':
      case 'rerun_push_failed': {
        if (now() < c.retryAt) return { wait: { until: c.retryAt, why: 'pushing the deps branch again' } };
        send({ type: 'retry_push' });
        break;
      }
      case 'awaiting_ci': {
        const got = await statusOf(host, env, c.sha, c.branch);
        if (got.state === 'pending') {
          if (now() - c.pushedAt < CI_TIMEOUT_MS) {
            step(`Waiting for CI on ${c.branch}${got.url ? `: ${got.url}` : ''}`);
            return { wait: { until: now() + CI_POLL_MS, why: `CI on ${c.branch}` } };
          }
          await dropBranch(host, env, c.branch);
          const reason = `CI on ${c.branch} did not finish within ${CI_TIMEOUT_MS / 3600_000} h${got.url ? `: ${got.url}` : ''}`;
          send({ type: 'ci_timeout', reason });
          break;
        }
        step(`CI ${got.state}: ${got.url}`);
        await dropBranch(host, env, c.branch);
        if (got.state === 'passed') {
          copyDepFiles(work('tried'), work('passing'));
          send({ type: 'ci_passed', url: got.url });
          break;
        }
        send({ type: 'ci_failed', failure: { url: got.url, log: got.log, jobs: got.jobs } });
        // red only where the base was already red this run: the set passed
        if (stateOf(snapshot) !== 'attributing') copyDepFiles(work('tried'), work('passing'));
        break;
      }
      case 'awaiting_reruns': {
        const rerun = await statusOf(host, env, c.rerun?.sha ?? '', c.rerun?.branch ?? '');
        const control = await statusOf(host, env, c.control?.sha ?? '', c.control?.branch ?? '');
        const branches = [c.rerun?.branch ?? '', c.control?.branch ?? ''];
        if (rerun.state === 'pending' || control.state === 'pending') {
          if (now() - c.pushedAt < CI_TIMEOUT_MS) {
            step(`Waiting for the reruns on ${branches.join(' and ')}`);
            return { wait: { until: now() + CI_POLL_MS, why: `CI on ${branches.join(' and ')}` } };
          }
          for (const b of branches) await dropBranch(host, env, b);
          send({ type: 'ci_timeout', reason: `the reruns did not finish within ${CI_TIMEOUT_MS / 3600_000} h` });
          break;
        }
        for (const b of branches) await dropBranch(host, env, b);
        const decided = (s: Exclude<CiStatus, { state: 'pending' }>) => ({
          url: s.url,
          log: s.state === 'failed' ? s.log : '',
          jobs: s.jobs,
        });
        if (!c.failure) throw new Error('reruns with no CI failure to judge');
        const verdict = attribute(c.failure, decided(rerun), decided(control));
        step(
          verdict.upgrade.length
            ? `${verdict.upgrade.join(', ')} failed with the upgrade twice and passed without it`
            : `Not the upgrade's: ${verdict.flakes.map((f) => `${f.job} (${f.kind === 'main' ? 'red on main too' : 'flaky'})`).join(', ')}`,
        );
        if (!verdict.upgrade.length) copyDepFiles(work('tried'), work('passing'));
        send({ type: 'judged', verdict });
        break;
      }
      case 'accepting': {
        accept(env, work('passing'));
        step(`Taken, for the next update to roll out: ${named(c.passed)}`);
        send({ type: 'accepted' });
        break;
      }
      case 'done':
        return { report: finish(host, env, snapshot, now()) };
      case 'failed':
        finish(host, env, snapshot, now());
        throw new Error(c.error);
      case 'bisecting':
        throw new Error('a dependency run rests in bisecting'); // it always moves on at once
    }
  }
}

// CI's word on a commit; a look that fails (GitHub down) counts as still running.
async function statusOf(host: Host, env: DepsEnv, sha: string, branch: string): Promise<CiStatus> {
  if (typeof env.ci === 'string') return { state: 'pending', url: '' };
  try {
    return await env.ci.status(sha);
  } catch (error) {
    host.log.warn(`deps: CI on ${branch}: ${(error as Error).message}`);
    return { state: 'pending', url: '' };
  }
}

export function depsTitle(report: Report): string {
  const taken = report.upgraded.length;
  const held = report.held.length;
  const flakes = report.flakes.length;
  const flaky = flakes ? `, ${flakes} flaky check${flakes === 1 ? '' : 's'} to fix` : '';
  const later = report.deferred.length;
  if (!taken && !held && later) return `${later} left for the next run${flaky}`;
  if (!taken && !held) return `Dependencies up to date${flaky}`;
  if (!held) return `${taken} ${taken === 1 ? 'dependency' : 'dependencies'} upgraded${flaky}`;
  if (!taken) return `${held} held back, none upgraded${flaky}`;
  return `${taken} upgraded, ${held} held back${flaky}`;
}

export function depsDetail(report: Report, notes: readonly string[] = []): string {
  const words = named(report.upgraded);
  const holds = report.held.map((h) => `${h.name} ${h.to} (${h.check})`).join(', ');
  const flakes = report.flakes
    .map((f) => `${f.job} ${f.kind === 'main' ? 'fails on main too' : 'is flaky'}: ${f.url}`)
    .join(', ');
  const later = named(report.deferred);
  return [
    words,
    holds && `held back: ${holds}`,
    flakes && `not the upgrades': ${flakes}`,
    later && `next run: ${later}${notes.length ? ` (${notes.join('; ')})` : ''}`,
  ]
    .filter(Boolean)
    .join(' · ');
}
