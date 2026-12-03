// The daily `deps-upgrade` job: our dependencies, Bun and the third-party pins in versions.json (the stacks' images,
// the agent image's base and tools) moved to their newest versions past the grace period, in a scratch copy of the
// current release; the checks run there in a sandboxed unit, and only what passes is
// kept, as the accepted overlay the next `agentctl update` builds a release from. When the whole set fails, each upgrade
// is tried alone on top of the ones that passed, so one bad package holds back only itself (held.json, with the check
// that failed and its last lines; tried again once a newer version appears).
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeJsonAtomic } from '@agentlab/files';
import { replaceFile } from '@agentlab/files/safe';
import type { Host } from '../context.ts';
import { buildCandidate, bunCandidate, imageCandidate, npmCandidate, type Sources } from './sources.ts';

export interface DepsEnv {
  release: string; // the current release folder: where every run starts
  dir: string; // <data>/state/deps: overlay, held.json, status.json, scratch, candidate Buns
  sources: Sources;
  bun: string; // the Bun running now
}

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
}

type Outcome = { ok: true } | { ok: false; check: string; log: string };

const key = (c: Candidate): string => `${c.kind}:${c.name}`;
const tail = (text: string): string => text.trim().split('\n').slice(-30).join('\n');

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

// Every upgrade there is, minus the ones held at that very version.
export async function candidates(host: Host, env: DepsEnv, held: Record<string, Held>): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const offer = (c: Candidate): void => {
    if (held[key(c)]?.version !== c.to) out.push(c);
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
  cpSync(env.release, scratch, { recursive: true, filter: (src) => !src.split('/').includes('node_modules') });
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

// The checks in a sandbox: no network, no write outside the scratch copy, a user of its own.
function sandboxed(scratch: string, cwd: string, argv: readonly string[]): string[] {
  return [
    'systemd-run',
    '--wait',
    '--pipe',
    '--collect',
    '--quiet',
    '-p',
    'DynamicUser=yes',
    '-p',
    'PrivateNetwork=yes',
    '-p',
    'ProtectSystem=strict',
    '-p',
    'ProtectHome=yes',
    '-p',
    'PrivateTmp=yes',
    '-p',
    `ReadWritePaths=${scratch}`,
    '-p',
    `WorkingDirectory=${cwd}`,
    '-E',
    'HOME=/tmp',
    ...argv,
  ];
}

// Install (with network), then each check in the sandbox; the first failure says which and how it ended.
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
  const install = await host.run([bun, 'install'], { cwd: scratch, timeoutMs: 1_800_000 });
  if (install.code !== 0) return { ok: false, check: 'install', log: tail(install.out) };
  await host.run(['chmod', '-R', 'a+rwX', scratch]); // the sandbox's user is none of ours
  const checks: [string, string, string[]][] = [
    ['verify', scratch, [bun, 'run', 'verify']],
    ['test', scratch, [bun, 'test']],
  ];
  if (existsSync(join(scratch, 'hub', 'web', 'package.json'))) {
    checks.push(['web', join(scratch, 'hub', 'web'), [bun, 'x', 'vitest', 'run']]);
  }
  for (const [name, cwd, argv] of checks) {
    const ran = await host.run(sandboxed(scratch, cwd, argv), { timeoutMs: 3_600_000 });
    if (ran.code !== 0) return { ok: false, check: name, log: tail(ran.out) };
  }
  return { ok: true };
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

function readHeld(env: DepsEnv): Record<string, Held> {
  try {
    return JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;
  } catch {
    return {};
  }
}

export interface Report {
  upgraded: Candidate[];
  held: (Candidate & { check: string })[];
}

export async function depsUpgrade(host: Host, env: DepsEnv): Promise<Report> {
  mkdirSync(env.dir, { recursive: true });
  const held = readHeld(env);
  const all = await candidates(host, env, held);
  const report: Report = { upgraded: [], held: [] };
  if (all.length) {
    const together = await tryOut(host, env, all);
    if (together.ok) {
      report.upgraded = all;
    } else {
      // one at a time on top of what passed, so a bad one holds back only itself
      for (const c of all) {
        const outcome = await tryOut(host, env, [...report.upgraded, c]);
        if (outcome.ok) {
          report.upgraded.push(c);
          delete held[key(c)];
        } else {
          held[key(c)] = { version: c.to, check: outcome.check, log: outcome.log, at: Date.now() };
          report.held.push({ ...c, check: outcome.check });
        }
      }
      // the scratch copy last holds a failed try: rebuild it from the passing set
      if (report.upgraded.length) await tryOut(host, env, report.upgraded);
    }
    if (report.upgraded.length) accept(env, join(env.dir, 'scratch'), report.upgraded);
    for (const c of report.upgraded) delete held[key(c)];
  }
  writeJsonAtomic(join(env.dir, 'held.json'), held);
  writeJsonAtomic(join(env.dir, 'status.json'), { at: Date.now(), ...report, heldTotal: Object.keys(held).length });
  rmSync(join(env.dir, 'scratch'), { recursive: true, force: true });
  const words = report.upgraded.map((c) => `${c.name} ${c.to}`).join(', ');
  const holds = report.held.map((c) => `${c.name} ${c.to} (${c.check})`).join(', ');
  host.store.event(
    'deps',
    report.upgraded.length ? `${report.upgraded.length} dependencies upgraded` : 'Dependencies up to date',
    [words, holds && `held back: ${holds}`].filter(Boolean).join(' · '),
    !report.held.length,
  );
  return report;
}
