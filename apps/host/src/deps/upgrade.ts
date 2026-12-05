// The daily `deps-upgrade` job: our dependencies, Bun and the third-party pins in versions.json (the stacks' images,
// the agent image's base and tools) moved to their newest versions past the grace period, in a scratch copy of the
// current release. Only a quick check runs here (install and typecheck, capped); the set is then pushed as a deps/*
// branch on the release's commit and CI decides (every suite, the browser click-through and the image builds run
// there, never on the host). What passes is kept as the accepted overlay the next `agentctl update` builds a release
// from. When the whole set fails, each upgrade is tried alone on top of the ones that passed, so one bad package holds
// back only itself (held.json, with the check or CI job that failed, its run and its lines; tried again once a newer
// version appears, or once the checks change). A CI failure is first checked against the same base without the
// upgrades (a control branch): when that fails too, the base is red, nothing is held and the run fails saying so. The
// run is a machine (machine.ts) saved in run.json.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { writeJsonAtomic } from '@agentlab/files';
import { replaceFile } from '@agentlab/files/safe';
import type { Host } from '../context.ts';
import type { Ran } from '../run.ts';
import type { Ci } from './ci.ts';
import {
  baseOf,
  begin,
  FINAL,
  MAX_ALONE,
  move,
  restore,
  save,
  stateOf,
  type RunEvent,
  type RunSnapshot,
  type SavedRun,
} from './machine.ts';
import { buildCandidate, bunCandidate, imageCandidate, npmCandidate, type Sources } from './sources.ts';

export interface DepsEnv {
  release: string; // the current release folder: where every run starts
  dir: string; // <data>/state/deps: overlay, held.json, status.json, run.json, scratch, candidate Buns
  sources: Sources;
  bun: string; // the Bun running now
  ci: Ci | string; // how sets are pushed and decided, or why they can't be (no sign-in to push with)
  now?: () => number; // epoch ms
  step?: (text: string) => void; // what it is doing now, for the job's log
}

export const CI_POLL_MS = 2 * 60_000;
export const CI_TIMEOUT_MS = 2 * 3600_000; // a run that hasn't finished by then: the run ends, nothing held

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
  log: string; // its last lines (for ci: the run, the failed job and its failed tests)
  at: number; // epoch ms
  checks: number; // the CHECKS it failed
  release?: string; // the release it failed on: a newer one (a fix may be in it) tries it again
  url?: string; // the CI run that failed it
}

// Raised when the checks themselves change, so what only the old checks held back is tried again (2: the sandbox could
// not reach the scratch copy, so every candidate failed `verify` with no output; 3: CI decides; 4: a red base no longer
// holds anything, so holds that may have been the base's are tried again).
export const CHECKS = 4;

type Outcome = { ok: true } | { ok: false; check: string; log: string };

const key = (c: Candidate): string => `${c.kind}:${c.name}`;
const tail = (text: string): string => text.trim().split('\n').slice(-80).join('\n');

// The release a run starts from, by its folder's name (its commit): a hold made on another release is tried again.
export function releaseOf(env: DepsEnv): string {
  try {
    return basename(realpathSync(env.release));
  } catch {
    return '';
  }
}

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

// Every upgrade there is, minus the ones held at that very version on this very release.
export async function candidates(host: Host, env: DepsEnv, held: Record<string, Held>): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const release = releaseOf(env);
  const offer = (c: Candidate): void => {
    const h = held[key(c)];
    if (h?.version !== c.to || h.release !== release) out.push(c);
  };
  for (const [name, from] of pinned(env.release)) {
    try {
      const to = await npmCandidate(env.sources, name, from);
      if (to) offer({ kind: 'npm', name, from, to });
    } catch (error) {
      host.log.warn(`deps: ${name}: ${String(error)}`);
    }
  }
  try {
    const from = bunVersionOf(env.release);
    const to = await bunCandidate(env.sources, from);
    if (to) offer({ kind: 'bun', name: 'bun', from, to });
  } catch (error) {
    host.log.warn(`deps: bun: ${String(error)}`);
  }
  const pins = versionsOf(env.release);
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

// The release copied into the scratch folder (no node_modules) with `set` applied.
export function prepare(env: DepsEnv, set: readonly Candidate[]): string {
  const scratch = join(env.dir, 'scratch');
  rmSync(scratch, { recursive: true, force: true });
  // the release's folder, not its `current` link: a copied link made every try write into the live release
  cpSync(realpathSync(env.release), scratch, {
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
  if (typed.code !== 0) return { ok: false, check: 'typecheck', log: why(typed) };
  return { ok: true };
}

// A release's dependency files, relative to its root: what a deps branch commits and the overlay holds.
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

// The release's commit's own dependency files: kept in BASE by the launcher when it applied an overlay (agentctl's
// overlay.ts), else the release's own.
export const BASE = '.deps-base';

export function commitFiles(env: DepsEnv): string {
  const kept = join(realpathSync(env.release), BASE);
  return existsSync(kept) ? kept : env.release;
}

// The dependency files CI passed become the accepted overlay (the one before it kept for a rollback). It lists all
// they differ from the commit's own by, so upgrades accepted before (already in the release) stay in it.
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
  // what agentctl needs to build a release from it: the versions, and the commit's lock they were tried against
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
  deferred: Candidate[]; // past the cap on tries alone: tried at the next run
}

// Where a call left the run: waiting (for CI, or to push again) until `until`, or ended with its report (and, when
// CI failed without any upgrade, why nothing was taken).
export type Advanced = { wait: { until: number; why: string } } | { report: Report; note?: string };

const RUN = 'run.json';
// the copy under check, what was pushed, what CI passed last, the base alone pushed as a control
const WORK = ['scratch', 'tried', 'passing', 'control'] as const;

// The commit a release folder was built from (<commit>-<overlay>).
export const commitOf = (release: string): string => /^[0-9a-f]{40}/.exec(release)?.[0] ?? '';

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

// The run saved in run.json, when there is one to carry on: one made on another release (agentlab was updated
// meanwhile) or that can't be read starts over.
async function savedRun(host: Host, env: DepsEnv, release: string): Promise<RunSnapshot | undefined> {
  let saved: SavedRun;
  try {
    saved = JSON.parse(readFileSync(join(env.dir, RUN), 'utf8')) as SavedRun;
  } catch {
    return undefined;
  }
  try {
    const snapshot = restore(saved);
    if (FINAL.includes(stateOf(snapshot))) return undefined;
    if (saved.context.release === release) return snapshot;
    await dropBranch(host, env, saved.context.branch);
    host.log.warn(`deps: the run on ${saved.context.release} starts over on ${release}`);
  } catch (error) {
    host.log.warn(`deps: ${(error as Error).message}: starting over`);
  }
  return undefined;
}

// A run that ended: its holds into held.json, what it took cleared from it, status.json and the event written.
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
      release: c.release,
      ...(h.url ? { url: h.url } : {}),
    };
  }
  const report: Report = {
    upgraded: state === 'done' ? c.passed : [],
    held: c.held.map((h) => ({ ...h.candidate, check: h.check })),
    deferred: c.deferred,
  };
  for (const u of report.upgraded) delete held[key(u)];
  writeJsonAtomic(join(env.dir, 'held.json'), held);
  writeJsonAtomic(join(env.dir, 'status.json'), {
    at,
    state,
    ...report,
    heldTotal: Object.keys(held).length,
    ...(c.error ? { error: c.error } : {}),
  });
  for (const d of WORK) rmSync(join(env.dir, d), { recursive: true, force: true });
  rmSync(join(env.dir, RUN), { force: true });
  // agentlab's own CI failing is no failure of the run's: said plainly, never as a failed run
  if (state === 'base_failed') {
    host.store.event('deps', 'CI failed without any upgrade: tried again at the next run', c.error, true);
    return report;
  }
  if (state !== 'done') {
    const titles: Partial<Record<typeof state, string>> = { ci_timeout: 'CI did not finish: nothing taken' };
    host.store.event('deps', titles[state] ?? 'Dependency run failed', c.error, false);
    return report;
  }
  const words = report.upgraded.map((u) => `${u.name} ${u.to}`).join(', ');
  const holds = report.held.map((h) => `${h.name} ${h.to} (${h.check})`).join(', ');
  const later = named(report.deferred);
  // a run that held some back still did its job: only one that took nothing it tried failed
  host.store.event(
    'deps',
    depsTitle(report),
    [words, holds && `held back: ${holds}`, later && `next run: ${later}`].filter(Boolean).join(' · '),
    report.upgraded.length > 0 || !report.held.length,
  );
  return report;
}

// Moves the run on from where run.json left it, until it waits or ends: found, checked here, pushed, decided by CI,
// bisected, taken. A job calls it again when its wait is over; a run that failed (no push, CI never finished) throws.
export async function depsUpgrade(host: Host, env: DepsEnv): Promise<Advanced> {
  mkdirSync(env.dir, { recursive: true });
  const now = env.now ?? Date.now;
  const step = env.step ?? ((): void => undefined);
  const release = releaseOf(env);
  let snapshot = (await savedRun(host, env, release)) ?? begin(release, commitOf(release));
  const send = (event: RunEvent): void => {
    snapshot = move(snapshot, event);
    writeJsonAtomic(join(env.dir, RUN), save(snapshot));
  };
  const work = (d: (typeof WORK)[number]): string => join(env.dir, d);
  for (;;) {
    const c = snapshot.context;
    const state = stateOf(snapshot);
    switch (state) {
      case 'finding': {
        step('Looking for newer versions (at least 7 days old)');
        const all = await candidates(host, env, readHeld(env));
        step(all.length ? `Found ${all.length}: ${named(all)}` : 'Nothing newer to try');
        send({ type: 'found', candidates: all });
        break;
      }
      case 'checking': {
        step(
          c.phase === 'together'
            ? `Checking ${named(c.trying)} together: install and typecheck here, then CI`
            : `Trying ${named(c.alone ? [c.alone] : [])} alone (${c.tries} of at most ${MAX_ALONE})`,
        );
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
      case 'pushing':
      case 'controlling': {
        const at = now();
        if (typeof env.ci === 'string' || !c.base) {
          const reason = typeof env.ci === 'string' ? env.ci : `the release ${c.release} names no commit`;
          send({ type: 'push_failed', reason, retryable: false, at });
          break;
        }
        let files = work('tried');
        let branch = branchName(at, c.trying);
        let message = `build(deps): ${named(c.trying)}`;
        if (state === 'controlling') {
          // the base the failed set was tried on, as pushed for it: the release's files, or what CI passed last
          const base = baseOf(c);
          files = work('control');
          copyDepFiles(base.length ? work('passing') : realpathSync(env.release), files);
          const suspects = c.phase === 'alone' && c.alone ? [c.alone] : c.trying;
          branch = `${branchName(at, base)}-control`;
          message = `build(deps): control, without ${named(suspects)}`;
          step(`CI failed: pushing the same base without ${named(suspects)}, to see whether it fails there too`);
        }
        step(`Pushing ${branch} for CI`);
        const pushed = await env.ci.push(files, c.base, branch, message.slice(0, 200));
        send(
          pushed.ok
            ? { type: 'pushed', branch, sha: pushed.sha, at }
            : { type: 'push_failed', reason: pushed.reason, retryable: true, at },
        );
        break;
      }
      case 'push_failed':
      case 'control_push_failed': {
        if (now() < c.retryAt) return { wait: { until: c.retryAt, why: 'pushing the deps branch again' } };
        send({ type: 'retry_push' });
        break;
      }
      case 'awaiting_ci':
      case 'awaiting_control': {
        if (typeof env.ci === 'string') {
          send({ type: 'ci_timeout', reason: env.ci });
          break;
        }
        let ci: Awaited<ReturnType<Ci['status']>>;
        try {
          ci = await env.ci.status(c.sha);
        } catch (error) {
          host.log.warn(`deps: CI on ${c.branch}: ${(error as Error).message}`);
          ci = { state: 'pending', url: '' };
        }
        if (ci.state === 'pending') {
          if (now() - c.pushedAt < CI_TIMEOUT_MS) {
            step(`Waiting for CI on ${c.branch}${ci.url ? `: ${ci.url}` : ''}`);
            return { wait: { until: now() + CI_POLL_MS, why: `CI on ${c.branch}` } };
          }
          await dropBranch(host, env, c.branch);
          const reason = `CI on ${c.branch} did not finish within ${CI_TIMEOUT_MS / 3600_000} h${ci.url ? `: ${ci.url}` : ''}`;
          send({ type: 'ci_timeout', reason });
          break;
        }
        step(`CI ${ci.state}: ${ci.url}`);
        await dropBranch(host, env, c.branch);
        if (ci.state === 'passed') {
          if (state === 'awaiting_ci') copyDepFiles(work('tried'), work('passing'));
          send({ type: 'ci_passed', url: ci.url });
        } else {
          send({ type: 'ci_failed', url: ci.url, log: ci.log });
        }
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
      case 'base_failed':
        step(c.error);
        return { report: finish(host, env, snapshot, now()), note: c.error };
      case 'failed':
      case 'ci_timeout':
        finish(host, env, snapshot, now());
        throw new Error(c.error);
      case 'bisecting':
        throw new Error('a dependency run rests in bisecting'); // it always moves on at once
    }
  }
}

export function depsTitle(report: Report): string {
  const taken = report.upgraded.length;
  const held = report.held.length;
  if (!taken && !held) return 'Dependencies up to date';
  if (!held) return `${taken} ${taken === 1 ? 'dependency' : 'dependencies'} upgraded`;
  if (!taken) return `${held} held back, none upgraded`;
  return `${taken} upgraded, ${held} held back`;
}
