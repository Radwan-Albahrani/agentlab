// The daily `deps-upgrade` job: our dependencies, Bun and the third-party pins in versions.json (the stacks' images,
// the agent image's base and tools) moved to their newest versions past the grace period, in a scratch copy of the
// current release; the workspace's checks run there for its packages and Bun, and only what passes is kept, as the
// accepted overlay the next `agentctl update` builds a release from (the pins with it, checked where they run). When
// the whole set fails, each upgrade is tried alone on top of the ones that passed, so one bad package holds back only
// itself (held.json, with the check that failed and its last lines; tried again once a newer version appears, or once
// the checks change).
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { writeJsonAtomic } from '@agentlab/files';
import { replaceFile } from '@agentlab/files/safe';
import type { Host } from '../context.ts';
import type { Ran } from '../run.ts';
import { buildCandidate, bunCandidate, imageCandidate, npmCandidate, type Sources } from './sources.ts';

export interface DepsEnv {
  release: string; // the current release folder: where every run starts
  dir: string; // <data>/state/deps: overlay, held.json, status.json, scratch, candidate Buns
  sources: Sources;
  bun: string; // the Bun running now
  step?: (text: string) => void; // what it is doing now, for the job's log
}

const named = (set: readonly Candidate[]): string => set.map((c) => `${c.name} ${c.to}`).join(', ');

export interface Candidate {
  kind: 'npm' | 'bun' | 'image' | 'build';
  name: string;
  from: string;
  to: string;
}

export interface Held {
  version: string;
  check: string; // which check failed: install, verify, test, web, download
  log: string; // its last lines
  at: number; // epoch ms
  checks: number; // the CHECKS it failed
  release?: string; // the release it failed on: a newer one (a fix may be in it) tries it again
}

// Raised when the checks themselves change, so what only the old checks held back is tried again (2: the sandbox could
// not reach the scratch copy, so every candidate failed `verify` with no output).
export const CHECKS = 2;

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

// A check is a guest on the host: in the agents' pool, capped, never swapping it out (an uncapped `bun test` once took
// 28 GB and froze it).
export const SANDBOX_LIMITS = [
  'Slice=agentlab.slice',
  'MemoryHigh=5G',
  'MemoryMax=6G',
  'MemorySwapMax=0',
  'CPUWeight=20',
];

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

// The workspace's checks matter for what the workspace runs on: its packages and Bun. Images and build pins are
// checked where they run: the registry has the tag (sources.ts), the stack comes up healthy after the deploy
// (agentctl's rollout) and the agent image builds and its agents come up (agentctl update), each rolled back and held.
export const checked = (c: Candidate): boolean => c.kind === 'npm' || c.kind === 'bun';

// What a failed command said, or that it said nothing.
export function why(ran: Ran): string {
  return tail(ran.out) || `exited with code ${ran.code} and printed nothing`;
}

// The scratch copy with `set` applied, installed (with network) when the workspace's packages or Bun moved, then (with
// `check`) each check: verify and hub/web's vitest in the sandbox, the tests as `scripts/check.sh tests` runs them (as
// root in a container, on a Valkey of their own); the first failure says which and how it ended.
export async function tryOut(host: Host, env: DepsEnv, set: readonly Candidate[], check = true): Promise<Outcome> {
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
  const install = await host.run([bun, 'install'], { cwd: scratch, timeoutMs: 1_800_000 });
  if (install.code !== 0) return { ok: false, check: 'install', log: why(install) };
  if (!check) return { ok: true };
  const web = existsSync(join(scratch, 'hub', 'web', 'package.json'));
  if (web) {
    const got = await host.run([bun, 'install', '--frozen-lockfile'], {
      cwd: join(scratch, 'hub', 'web'),
      timeoutMs: 1_800_000,
    });
    if (got.code !== 0) return { ok: false, check: 'install', log: why(got) };
  }
  await host.run(['chmod', '-R', 'a+rwX', scratch]); // the sandbox's user is none of ours
  const checks: [string, string[], Record<string, string>?][] = [
    ['verify', sandboxed(scratch, bun, '.', ['run', 'verify'])],
  ];
  if (web) checks.push(['web', sandboxed(scratch, bun, 'hub/web', ['--bun', 'vitest', 'run', '--maxWorkers=2'])]);
  for (const dir of testDirs(scratch)) {
    checks.push(['test', [join(scratch, 'scripts', 'check.sh'), 'tests'], { TESTS: dir, CHECK_MEMORY: '6g' }]);
  }
  for (const [name, argv, vars] of checks) {
    const ran = await host.run(argv, { cwd: scratch, timeoutMs: 3_600_000, ...(vars ? { env: vars } : {}) });
    if (ran.code !== 0) return { ok: false, check: name, log: why(ran) };
  }
  return { ok: true };
}

// The test suites one at a time, as the owner runs them: each workspace package and app with tests, then the scripts'.
export function testDirs(root: string): string[] {
  const hasTests = (dir: string): boolean =>
    readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' }).some(
      (f) => f.endsWith('.test.ts') && !f.split('/').includes('node_modules'),
    );
  return [...manifests(root).slice(1).map(dirname), 'scripts'].filter((d) => existsSync(join(root, d)) && hasTests(d));
}

// The passing scratch copy's dependency files become the accepted overlay (the one before it kept for a rollback).
export function accept(env: DepsEnv, scratch: string, set: readonly Candidate[]): void {
  const next = join(env.dir, 'overlay.new');
  rmSync(next, { recursive: true, force: true });
  const files = [
    ...manifests(scratch),
    'bun.lock',
    '.bun-version',
    ...(existsSync(join(scratch, 'versions.json')) ? ['versions.json'] : []),
  ];
  for (const rel of files) {
    mkdirSync(dirname(join(next, rel)), { recursive: true });
    cpSync(join(scratch, rel), join(next, rel));
  }
  const baseLock = createHash('sha256')
    .update(readFileSync(join(env.release, 'bun.lock')))
    .digest('hex');
  // what agentctl needs to build a release from it: the versions, and the lock they were tried against
  writeJsonAtomic(join(next, 'overlay.json'), {
    at: Date.now(),
    baseLock,
    npm: Object.fromEntries(set.filter((c) => c.kind === 'npm').map((c) => [c.name, c.to])),
    bun: set.find((c) => c.kind === 'bun')?.to ?? null,
    images: Object.fromEntries(set.filter((c) => c.kind === 'image').map((c) => [c.name, c.to])),
    builds: Object.fromEntries(set.filter((c) => c.kind === 'build').map((c) => [c.name, c.to])),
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
}

export async function depsUpgrade(host: Host, env: DepsEnv): Promise<Report> {
  mkdirSync(env.dir, { recursive: true });
  const held = readHeld(env);
  const step = env.step ?? ((): void => undefined);
  step('Looking for newer versions (at least 7 days old)');
  const all = await candidates(host, env, held);
  step(all.length ? `Found ${all.length}: ${named(all)}` : 'Nothing newer to try');
  const report: Report = { upgraded: [], held: [] };
  if (all.length) {
    const code = all.filter(checked);
    const pins = all.filter((c) => !checked(c));
    const passed: Candidate[] = [];
    if (code.length) step(`Checking ${named(code)} together: install, typecheck, lint, tests`);
    const together: Outcome = code.length ? await tryOut(host, env, all) : { ok: true };
    if (together.ok) {
      passed.push(...code);
    } else {
      step(`Together they failed the ${together.check} check: trying each alone`);
      // one at a time on top of what passed, so a bad one holds back only itself
      for (const c of code) {
        step(`Trying ${c.name} ${c.to} alone`);
        const outcome = await tryOut(host, env, [...passed, c, ...pins]);
        step(
          outcome.ok ? `${c.name} ${c.to} passed` : `${c.name} ${c.to} failed the ${outcome.check} check: held back`,
        );
        if (outcome.ok) {
          passed.push(c);
        } else {
          held[key(c)] = {
            version: c.to,
            check: outcome.check,
            log: outcome.log,
            at: Date.now(),
            checks: CHECKS,
            release: releaseOf(env),
          };
          report.held.push({ ...c, check: outcome.check });
        }
      }
    }
    report.upgraded = [...passed, ...pins];
    // the scratch copy holds the last try, which may have failed: made again from what is taken, its lock installed
    if (!together.ok || !code.length) {
      const settled = await tryOut(host, env, report.upgraded, false);
      if (!settled.ok) throw new Error(`deps: the passing set no longer installs: ${settled.log}`);
    }
    if (report.upgraded.length) {
      accept(env, join(env.dir, 'scratch'), report.upgraded);
      step(`Taken, for the next update to roll out: ${named(report.upgraded)}`);
    }
    for (const c of report.upgraded) delete held[key(c)];
  }
  writeJsonAtomic(join(env.dir, 'held.json'), held);
  writeJsonAtomic(join(env.dir, 'status.json'), { at: Date.now(), ...report, heldTotal: Object.keys(held).length });
  rmSync(join(env.dir, 'scratch'), { recursive: true, force: true });
  const words = report.upgraded.map((c) => `${c.name} ${c.to}`).join(', ');
  const holds = report.held.map((c) => `${c.name} ${c.to} (${c.check})`).join(', ');
  // a run that held some back still did its job: only one that took nothing it tried failed
  host.store.event(
    'deps',
    depsTitle(report),
    [words, holds && `held back: ${holds}`].filter(Boolean).join(' · '),
    report.upgraded.length > 0 || !report.held.length,
  );
  return report;
}

export function depsTitle(report: Report): string {
  const taken = report.upgraded.length;
  const held = report.held.length;
  if (!taken && !held) return 'Dependencies up to date';
  if (!held) return `${taken} ${taken === 1 ? 'dependency' : 'dependencies'} upgraded`;
  if (!taken) return `${held} held back, none upgraded`;
  return `${taken} upgraded, ${held} held back`;
}
