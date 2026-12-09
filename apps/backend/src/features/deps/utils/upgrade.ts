// The daily `deps-upgrade` job: our dependencies, Bun and the third-party pins in versions.json (the stacks' images,
// the agent image's base and tools) moved to their newest versions past the grace period, on every machine that runs
// agentlab (the repo itself is kept current by Dependabot). Every run starts from the deployed release plus the
// accepted overlay (the base) and checks a set here, capped: install, typecheck, then the tests the change can affect
// (scripts/ci/affected.ts), one app or package at a time, never a whole suite in one process. A red test is attributed
// before anything is held (machine.ts, attribute.ts): a failure that is not the upgrade's is a flake, recorded and
// shown once, and the upgrade is taken. What passes is kept as the accepted overlay the next `agentctl update` builds
// a release from (and rolls back when a service breaks). A held upgrade (held.json, with the check that failed and its
// lines) is tried again once the release moves on or a newer version appears. The run is a machine saved in run.json;
// a job started while another process moves the run joins it instead of starting another.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { flakeWords } from '@agentlab/core/host';
import { writeJsonAtomic } from '@agentlab/platform/files';
import { replaceFile } from '@agentlab/platform/files/safe';
import { firstError } from '@agentlab/platform/releases';
import {
  CHECKS,
  liveHolds,
  manifests,
  pinned,
  readManifest,
  type DepsHold as Held,
} from '@agentlab/platform/releases/held';
import type { Host } from '../../../entry/host/context.ts';
import type { Ran } from '../../../utils/run.ts';
import { attribute } from './attribute.ts';
import { problems, whyFailed } from './logs.ts';
import {
  begin,
  FINAL,
  MAX_ALONE,
  redJobs,
  move,
  restore,
  RUN_MAX_MS,
  save,
  stateOf,
  type Failure,
  type Flake,
  type RunEvent,
  type RunSnapshot,
  type SavedRun,
  type Verdict,
} from '../machine.ts';
import { buildCandidate, bunCandidate, imageCandidate, npmCandidate, type Sources } from './sources.ts';

export interface DepsEnv {
  release: string; // the deployed release (agentctl's `current` link): the run's base, its overlay.ts, Bun's release key
  dir: string; // <data>/state/deps: overlay, held.json, status.json, run.json, the base, scratch, candidate Buns
  sources: Sources;
  bun: string; // the Bun running now
  valkey: string; // a valkey-server for the tests that run on a real Valkey (missing: those tests skip)
  now?: () => number; // epoch ms
  step?: (text: string) => void; // what it is doing now, for the job's log
}

const named = (set: readonly Candidate[]): string => set.map((c) => `${c.name} ${c.to}`).join(', ');

export interface Candidate {
  kind: 'npm' | 'bun' | 'image' | 'build';
  name: string;
  from: string;
  to: string;
}

type Outcome = { ok: true; verdict: Verdict } | { ok: false; check: string; log: string };

const key = (c: Candidate): string => `${c.kind}:${c.name}`;
const tail = (text: string): string => text.trim().split('\n').slice(-80).join('\n');

// versions.json: {images: {name: image reference}, builds: {name: version}}.
export interface Versions {
  images: Record<string, string>;
  builds: Record<string, string>;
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

// Where the run's base is: the deployed release's tree with the accepted overlay applied.
export const baseTree = (env: DepsEnv): string => join(env.dir, 'base');

// The commit a release was built from: its folder is named for it (agentctl's <commit>-<overlay>[-partial]).
export function releaseCommit(release: string): string {
  const name = basename(realpathSync(release));
  return /^[0-9a-f]{40}(?=-|$)/.exec(name)?.[0] ?? name;
}

// Every upgrade there is past the base, minus the ones held at that very version on this very release.
export async function candidates(
  host: Host,
  env: DepsEnv,
  held: Record<string, Held>,
  release: string,
): Promise<Candidate[]> {
  const root = baseTree(env);
  const out: Candidate[] = [];
  const offer = (c: Candidate): void => {
    const h = held[key(c)];
    if (h?.version !== c.to || h.release !== release) out.push(c);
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

// Where the sandbox sees the scratch copy, the Bun it runs and the Valkey its queue tests start: bound there, as the
// sandbox has a / of its own, without the data folder they live in.
export const SANDBOX_SCRATCH = '/run/deps-check';
export const SANDBOX_BUN = '/run/deps-bun';
export const SANDBOX_VALKEY = '/run/deps-valkey';
export const SANDBOX_QUEUE = '/tmp/deps-queue.sock'; // in the unit's own /tmp

// A check is a guest on the host: in the agents' pool, capped, never swapping it out, and stopped when it runs long
// (an uncapped `bun test` once took 28 GB and froze it; tests run one app or package at a time).
export const LIMITS = ['MemoryHigh=2560M', 'MemoryMax=3G', 'MemorySwapMax=0', 'CPUWeight=20'];
export const SANDBOX_LIMITS = ['Slice=agentlab.slice', ...LIMITS, 'RuntimeMaxSec=900'];
export const INSTALL_S = 1800;

// The install, which needs the network: capped as a scope of its own in the agents' pool.
// The units a run's checks run in, named so only one of each runs and a new run stops what a killed one left running.
export const INSTALL_UNIT = 'agentlab-deps-install';
export const CHECK_UNIT = 'agentlab-deps-check';

export function capped(argv: readonly string[], seconds = INSTALL_S): string[] {
  return [
    'systemd-run',
    '--quiet',
    '--scope',
    `--unit=${INSTALL_UNIT}`,
    '--collect',
    '--slice=agentlab.slice',
    ...[...LIMITS, `RuntimeMaxSec=${seconds}`].flatMap((p) => ['-p', p]),
    ...argv,
  ];
}

// A Valkey of the unit's own on a socket in its /tmp, started before Bun; it stops with the unit.
const START_QUEUE =
  `${SANDBOX_VALKEY}/valkey-server --port 0 --unixsocket ${SANDBOX_QUEUE} --save '' --appendonly no --dir /tmp ` +
  `--pidfile /tmp/deps-valkey.pid --daemonize yes >/dev/null && ` +
  `for _ in $(seq 50); do [ -S ${SANDBOX_QUEUE} ] && break; sleep 0.1; done; exec "$0" "$@"`;

// What the tests ask of root, as CI runs them: chown and chmod files of any owner, read and write root-only ones. Each
// is needed: without CAP_CHOWN, CAP_FOWNER or CAP_DAC_OVERRIDE a third of the folders fail.
const SANDBOX_CAPS = 'CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE';

// The only host folders a sandbox has (the rest of / is an empty folder, so nothing of the data folder, /opt, /mnt,
// /var or /run is there): the system, read-only.
const SANDBOX_SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib64'];

// And of /etc only what programs need to run (users, name lookups, certificates, the dynamic linker, git's and the
// time zone's files), never the rest: a systemd `InaccessiblePaths` over a secret does not hold against root's
// CAP_DAC_OVERRIDE, so what the sandbox must not read is not put there. `-`: missing on a host is fine.
const SANDBOX_ETC = [
  'passwd',
  'group',
  'nsswitch.conf',
  'hosts',
  'resolv.conf',
  'localtime',
  'timezone',
  'os-release',
  'protocols',
  'services',
  'shells',
  'mime.types',
  'alternatives',
  'ld.so.cache',
  'ld.so.conf',
  'ld.so.conf.d',
  'ca-certificates.conf',
  'ssl/certs',
  'gitconfig',
];

// What else a sandbox shuts out: privileges, the kernel, other processes, devices, personalities, namespaces, system
// calls beyond a service's, and sockets but the loopback and unix ones the tests use. (RestrictSUIDSGID stays off: the
// file tests make setgid folders.)
const SANDBOX_HARDENING = [
  'NoNewPrivileges=yes',
  'ProtectKernelTunables=yes',
  'ProtectKernelModules=yes',
  'ProtectKernelLogs=yes',
  'ProtectControlGroups=yes',
  'ProtectProc=invisible',
  'ProcSubset=pid',
  'PrivateDevices=yes',
  'LockPersonality=yes',
  'RestrictNamespaces=yes',
  'SystemCallFilter=@system-service',
  'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
];

// The empty folder a sandbox takes as its /, made when it is missing.
export function sandboxRoot(env: DepsEnv): string {
  const root = join(env.dir, 'sandbox-root');
  mkdirSync(root, { recursive: true });
  return root;
}

// A check in a sandbox: root as in CI (the tests chown to the agent's uid and write root-only files, which a user of
// its own can't), but in a / of its own (`root`, an empty folder) holding only the read-only system, the scratch copy,
// Bun and Valkey, with no network, no write outside the scratch copy, only the capabilities the tests need and a
// memory cap. Root there reads all of what it has, so the data folder, secrets, state and the Docker and systemd
// sockets are what it must not have. `bun` (on PATH too, for the scripts that call it) and `cwd` (relative to the
// scratch copy) as the sandbox sees them; with `valkey` (a valkey-server), a Valkey of its own for the tests that need one.
export function sandboxed(
  root: string,
  scratch: string,
  bun: string,
  cwd: string,
  args: readonly string[],
  valkey = '',
): string[] {
  const queue = valkey
    ? ['-p', `BindReadOnlyPaths=${dirname(valkey)}:${SANDBOX_VALKEY}`, '-E', `AGENTLAB_TEST_QUEUE=${SANDBOX_QUEUE}`]
    : [];
  return [
    'systemd-run',
    `--unit=${CHECK_UNIT}`,
    '--wait',
    '--pipe',
    '--collect',
    '-p',
    'PrivateNetwork=yes',
    '-p',
    'ProtectSystem=strict',
    '-p',
    'ProtectHome=yes',
    '-p',
    'PrivateTmp=yes',
    '-p',
    `RootDirectory=${root}`,
    ...SANDBOX_SYSTEM.flatMap((p) => ['-p', `BindReadOnlyPaths=${p}`]),
    '-p',
    'TemporaryFileSystem=/etc:ro',
    ...SANDBOX_ETC.flatMap((p) => ['-p', `BindReadOnlyPaths=-/etc/${p}`]),
    '-p',
    `CapabilityBoundingSet=${SANDBOX_CAPS}`,
    ...SANDBOX_HARDENING.flatMap((p) => ['-p', p]),
    ...SANDBOX_LIMITS.flatMap((p) => ['-p', p]),
    '-p',
    `BindPaths=${scratch}:${SANDBOX_SCRATCH}`,
    '-p',
    `BindReadOnlyPaths=${dirname(bun)}:${SANDBOX_BUN}`,
    ...queue,
    '-p',
    `WorkingDirectory=${join(SANDBOX_SCRATCH, cwd)}`,
    '-E',
    'HOME=/tmp',
    '-E',
    `PATH=${SANDBOX_BUN}:/usr/local/bin:/usr/bin:/bin`,
    // systemd-run looks the program up outside the sandbox, where the bound path isn't
    '/usr/bin/env',
    ...(valkey ? ['sh', '-c', START_QUEUE] : []),
    join(SANDBOX_BUN, basename(bun)),
    ...args,
  ];
}

// What needs an install and a typecheck: the workspace's packages and Bun. The image and build pins are checked by
// the tests that read them (the stacks' renders) and, after the deploy, by agentctl's rollout and update, which roll a
// bad pin back and hold it.
export const checked = (c: Candidate): boolean => c.kind === 'npm' || c.kind === 'bun';

// What a failed command said, or that it said nothing.
export function why(ran: Ran): string {
  return tail(ran.out) || `exited with code ${ran.code} and printed nothing`;
}

// The bun tests under a folder: bunfig.toml leaves out the e2e folders (they run against built images)
const testFiles = (root: string, dir: string): string[] =>
  existsSync(join(root, dir))
    ? readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' }).filter(
        (f) => f.endsWith('.test.ts') && !f.split('/').some((part) => part === 'node_modules' || part === 'e2e'),
      )
    : [];

const hasTests = (root: string, dir: string): boolean => testFiles(root, dir).length > 0;

// A folder with more test files than this runs as one test run per feature folder in it (tests/backend holds a feature
// folder each), never all in one process: a whole app's suite in one run outgrows its time and memory cap.
const SPLIT_OVER_FILES = 12;

// The test runs of the folders: each as it is, or, for a big one, its feature folders (and any test file beside them).
export function testUnits(root: string, folders: readonly string[]): string[] {
  return folders.flatMap((folder) => {
    if (testFiles(root, folder).length <= SPLIT_OVER_FILES) return [folder];
    return readdirSync(join(root, folder), { withFileTypes: true })
      .filter((e) => (e.isDirectory() ? !['support', 'node_modules'].includes(e.name) : e.name.endsWith('.test.ts')))
      .map((e) => `${folder}/${e.name}`)
      .filter((unit) => unit.endsWith('.test.ts') || hasTests(root, unit))
      .sort();
  });
}

// Every folder under tests/ with bun tests (the web app's are Vitest's, tests/support the harness).
export function testFolders(root: string): string[] {
  const top = join(root, 'tests');
  if (!existsSync(top)) return [];
  return readdirSync(top)
    .filter((d) => !['web', 'ui', 'support'].includes(d))
    .map((d) => `tests/${d}`)
    .filter((d) => hasTests(root, d))
    .sort();
}

// The test runs for what the set can affect: the folders the copy's own scripts/ci/affected.ts picks, reading its
// dependency files against the base's (every folder with tests when it can't say), each cut into its features.
export async function affectedTests(host: Host, env: DepsEnv, scratch: string): Promise<string[]> {
  const script = join(scratch, 'scripts', 'ci', 'affected.ts');
  const ran = await host.run([env.bun, script, '--deps-dirs', baseTree(env), scratch], { cwd: scratch });
  const picked = /^\s*tests=(.*)$/m.exec(ran.out)?.[1]?.trim();
  if (ran.code !== 0 || picked === undefined) {
    host.log.warn(`deps: the tests the change affects could not be read, so all run: ${why(ran)}`);
    return testUnits(scratch, testFolders(scratch));
  }
  if (picked === 'all') return testUnits(scratch, testFolders(scratch));
  return testUnits(
    scratch,
    picked.split(' ').filter((d) => d && hasTests(scratch, d)),
  );
}

const testName = (folder: string): string => `tests (${folder})`;

// Each folder's tests in a sandboxed unit of its own, one after another: which passed, and why the red ones failed.
async function runTests(
  host: Host,
  env: DepsEnv,
  tree: string,
  bun: string,
  folders: readonly string[],
  doing = 'Running',
): Promise<Failure> {
  const valkey = env.valkey && existsSync(env.valkey) ? env.valkey : '';
  const jobs: Failure['jobs'] = [];
  const logs: string[] = [];
  for (const [i, folder] of folders.entries()) {
    env.step?.(`${doing} ${folder} (${i + 1} of ${folders.length})`);
    // `./`: Bun reads a bare name as a filter, so `scripts` would also run another app's tests
    const ran = await host.run(
      sandboxed(sandboxRoot(env), tree, bun, '.', ['test', '--timeout', '30000', `./${folder}`], valkey),
      { cwd: tree, timeoutMs: 960_000 },
    );
    jobs.push({ name: testName(folder), ok: ran.code === 0 });
    if (ran.code !== 0) logs.push(`${testName(folder)}:\n${whyFailed(ran.out) || why(ran)}`);
  }
  return { log: logs.join('\n\n'), jobs };
}

// The base installed once a run, for the tests run on it alone; undefined when it is, else why it can't be.
async function installBase(host: Host, env: DepsEnv): Promise<string | undefined> {
  const base = baseTree(env);
  if (existsSync(join(base, 'node_modules'))) return undefined;
  const ran = await host.run(capped([env.bun, 'install', '--frozen-lockfile']), {
    cwd: base,
    timeoutMs: (INSTALL_S + 60) * 1000,
  });
  if (ran.code !== 0) {
    rmSync(join(base, 'node_modules'), { recursive: true, force: true });
    return why(ran);
  }
  return undefined;
}

// The tests the set can affect; a red one already red on the base this run is the base's at once, any other is run
// again on the set and on the base alone (attribute.ts) before it can hold the set back.
async function testSet(
  host: Host,
  env: DepsEnv,
  scratch: string,
  bun: string,
  folders: readonly string[],
  baseRed: readonly string[],
): Promise<Verdict> {
  const step = env.step ?? ((): void => undefined);
  const first = await runTests(host, env, scratch, bun, folders);
  const red = redJobs(first.jobs);
  const known: Flake[] = red.filter((j) => baseRed.includes(j)).map((job) => ({ job, kind: 'base', log: '' }));
  const again = folders.filter((f) => red.includes(testName(f)) && !baseRed.includes(testName(f)));
  if (!again.length) return { upgrade: [], log: '', flakes: known, baseRed: [] };
  step(`${again.map(testName).join(', ')} failed: running again with and without the upgrade`);
  const rerun = await runTests(host, env, scratch, bun, again, 'Running again with the upgrade:');
  const notInstalled = await installBase(host, env);
  const control: Failure = notInstalled
    ? { log: `the base could not be installed: ${notInstalled}`, jobs: [] }
    : await runTests(host, env, baseTree(env), env.bun, again, 'Running again without the upgrade:');
  const verdict = attribute(
    { ...first, jobs: first.jobs.filter((j) => again.map(testName).includes(j.name)) },
    rerun,
    control,
  );
  return { ...verdict, flakes: [...known, ...verdict.flakes] };
}

// The scratch copy with `set` applied, checked: installed (with network, capped) and typechecked in the sandbox when
// the workspace's packages or Bun moved, then the tests it can affect. A failed check says which and how it ended; the
// tests end in a verdict on whose failure each red one is.
export async function tryOut(
  host: Host,
  env: DepsEnv,
  set: readonly Candidate[],
  baseRed: readonly string[] = [],
): Promise<Outcome> {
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
  const folders = await affectedTests(host, env, scratch);
  if (!set.some(checked) && !folders.length)
    return { ok: true, verdict: { upgrade: [], log: '', flakes: [], baseRed: [] } };
  const install = await host.run(capped([bun, 'install']), { cwd: scratch, timeoutMs: (INSTALL_S + 60) * 1000 });
  if (install.code !== 0) return { ok: false, check: 'install', log: why(install) };
  if (set.some(checked)) {
    const typed = await host.run(sandboxed(sandboxRoot(env), scratch, bun, '.', ['run', 'typecheck']), {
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
  }
  return { ok: true, verdict: await testSet(host, env, scratch, bun, folders, baseRed) };
}

// A tree's dependency files, relative to its root: what the overlay holds.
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

// The release commit's own dependency files, kept in BASE by the launcher's overlay.ts when it applied the overlay.
export const BASE = '.deps-base';
// This install's own pins in env.dir, which the launcher's overlay.ts keeps and applies to every release and base.
export const PINS = 'pins.json';

export function commitFiles(env: DepsEnv): string {
  const kept = join(baseTree(env), BASE);
  return existsSync(kept) ? kept : baseTree(env);
}

// The dependency files that passed become the accepted overlay (the one before it kept for a rollback). It lists all
// they differ from the commit's own by, so upgrades accepted before (carried in the base) stay in it.
export function accept(env: DepsEnv, passing: string): void {
  const next = join(env.dir, 'overlay.new');
  copyDepFiles(passing, next);
  const base = commitFiles(env);
  const baseLock = createHash('sha256')
    .update(readFileSync(join(base, 'bun.lock')))
    .digest('hex');
  const was = versionsOf(base);
  const installed = versionsOf(baseTree(env)); // this install's pins the run started from (agentctl's overlay.ts)
  const now = versionsOf(passing);
  // what differs from the commit, and what the run moved: an upgrade that lands on the commit's version must still
  // reach the install, whose own pins (state/deps/pins.json) win over the commit's
  const moved = (kind: 'images' | 'builds'): Record<string, string> =>
    Object.fromEntries(
      Object.entries(now[kind]).filter(([name, v]) => was[kind][name] !== v || installed[kind][name] !== v),
    );
  const pinnedBefore = pinned(base);
  const bun = bunVersionOf(passing);
  const bunMoved = bun !== bunVersionOf(base) || bun !== bunVersionOf(baseTree(env));
  // what agentctl needs to build a release from it: the versions, and the commit's lock they were tried against
  writeJsonAtomic(join(next, 'overlay.json'), {
    at: Date.now(),
    baseLock,
    npm: Object.fromEntries([...pinned(passing)].filter(([name, v]) => pinnedBefore.get(name) !== v)),
    bun: bunMoved ? bun : null,
    images: moved('images'),
    builds: moved('builds'),
  });
  const current = join(env.dir, 'overlay');
  const previous = join(env.dir, 'overlay.prev');
  if (existsSync(current)) {
    rmSync(previous, { recursive: true, force: true });
    replaceFile(current, previous);
  }
  replaceFile(next, current);
}

// The holds that still count against the base: older checks' holds and versions the base already has are dropped.
export function readHeld(env: DepsEnv): Record<string, Held> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8'));
  } catch {
    return {};
  }
  return liveHolds(raw, baseTree(env));
}

export interface Report {
  upgraded: Candidate[];
  held: (Candidate & { check: string })[];
  deferred: Candidate[]; // past the cap on tries alone or the run's time: tried at the next run
  flakes: Flake[]; // test failures that were not an upgrade's: bugs to fix
}

// Where a call left the run: ended with its report, or joined to the run another process moves.
export type Advanced = { report: Report } | { joined: string };

const RUN = 'run.json';
const LOCK = 'run.lock';
// the base, the copy under check, what passed last
const WORK = ['base', 'scratch', 'passing'] as const;
// what the job left when CI decided (its git, branches' files and lease): gone once a run here starts
const LEFTOVERS = ['git', 'tried', 'control', 'based', 'lease.json'];

// The run saved in run.json, when there is one to carry on; one that can't be read starts over.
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
      release: c.release,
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
    release: c.release,
    upgraded: report.upgraded,
    held: c.held.map((h) => ({ ...h.candidate, check: h.check, why: firstError(h.check, h.log) })),
    deferred: report.deferred,
    flakes: report.flakes.map((f) => ({ job: f.job, kind: f.kind })),
    notes: c.notes,
    heldTotal: Object.keys(held).length,
    ...(c.error ? { error: c.error } : {}),
  });
  for (const d of WORK) rmSync(join(env.dir, d), { recursive: true, force: true });
  rmSync(join(env.dir, RUN), { force: true });
  if (state !== 'done') {
    host.events.record('deps', 'Dependency run failed', c.error, false);
    return report;
  }
  host.events.record('deps', depsTitle(report), depsDetail(report, c.notes), true);
  return report;
}

// The release's own tree as its commit has it: its files without the installed packages, the commit's dependency
// files put back from BASE (the release was built with the overlay applied).
function checkoutRelease(release: string, tree: string): void {
  const from = realpathSync(release);
  rmSync(tree, { recursive: true, force: true });
  cpSync(from, tree, {
    recursive: true,
    filter: (src) => {
      const rel = relative(from, src);
      return rel !== BASE && rel !== '.built' && !rel.split('/').includes('node_modules');
    },
  });
  if (existsSync(join(from, BASE))) cpSync(join(from, BASE), tree, { recursive: true });
}

// The base: the deployed release's tree with this install's pins and the accepted overlay applied by the release's
// own overlay.ts (the launcher's, so a run tries exactly what a release would build), the commit's own files kept in
// BASE.
async function buildBase(host: Host, env: DepsEnv): Promise<void> {
  const tree = baseTree(env);
  checkoutRelease(env.release, tree);
  const overlay = join(env.dir, 'overlay');
  if (!existsSync(join(overlay, 'overlay.json')) && !existsSync(join(env.dir, PINS))) return;
  const script = join(env.release, 'apps', 'agentctl', 'src', 'features', 'updates', 'utils', 'overlay.ts');
  const ran = await host.run([env.bun, script, tree, overlay]);
  if (ran.code !== 0) throw new Error(`the accepted upgrades could not be applied to the release: ${why(ran)}`);
  for (const l of ran.out.split('\n').filter((x) => x.includes('deps:'))) host.log.info(l.trim());
}

// Moves the run on from where run.json left it until it ends: the release and its base, found, checked here,
// attributed, bisected, taken. A job started while another process moves the run joins it.
export async function depsUpgrade(host: Host, env: DepsEnv): Promise<Advanced> {
  mkdirSync(env.dir, { recursive: true });
  const now = env.now ?? Date.now;
  const release = lock(env);
  if (!release) return { joined: 'another process moving the run now' };
  try {
    // a cancelled or killed job's checks outlive it (only `systemd-run --wait` dies): stop them before this one starts
    await host.run(['systemctl', 'stop', `${CHECK_UNIT}.service`, `${INSTALL_UNIT}.scope`]);
    const saved = savedRun(host, env);
    if (!saved) for (const d of LEFTOVERS) rmSync(join(env.dir, d), { recursive: true, force: true });
    return await advance(host, env, saved ?? begin(now()));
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
  for (;;) {
    const c = snapshot.context;
    switch (stateOf(snapshot)) {
      case 'finding': {
        step('Copying the deployed release and applying the accepted upgrades to it');
        let release: string;
        try {
          release = releaseCommit(env.release);
          await buildBase(host, env);
        } catch (error) {
          send({ type: 'unreachable', reason: (error as Error).message });
          break;
        }
        step(`Looking for newer versions (at least 7 days old) on release ${release.slice(0, 7)}`);
        const all = await candidates(host, env, readHeld(env), release);
        step(all.length ? `Found ${all.length}: ${named(all)}` : 'Nothing newer to try');
        send({ type: 'found', release, candidates: all });
        break;
      }
      case 'checking': {
        if (now() - c.startedAt >= RUN_MAX_MS) {
          send({ type: 'deadline', reason: `the run reached its ${RUN_MAX_MS / 3600_000} h` });
          break;
        }
        step(
          c.phase === 'together'
            ? `Checking ${named(c.trying)} together on this machine: install, typecheck and the tests it affects`
            : `Trying ${named(c.alone ? [c.alone] : [])} alone (${c.tries} of at most ${MAX_ALONE})`,
        );
        // the base went missing (a cleanup): built again from the release
        if (!existsSync(baseTree(env))) await buildBase(host, env);
        const outcome = await tryOut(host, env, c.trying, c.baseRed);
        if (!outcome.ok) {
          step(`It failed the ${outcome.check} check`);
          send({ type: 'check_failed', check: outcome.check, log: outcome.log });
          break;
        }
        const { verdict } = outcome;
        if (verdict.upgrade.length)
          step(`${verdict.upgrade.join(', ')} failed with the upgrade twice and passed without it`);
        else if (verdict.flakes.length) {
          step(`Not the upgrade's: ${flakeWords(verdict.flakes).join('; ')}`);
        }
        if (!verdict.upgrade.length) copyDepFiles(join(env.dir, 'scratch'), join(env.dir, 'passing'));
        send({ type: 'checked', verdict });
        break;
      }
      case 'accepting': {
        // the base went missing (a cleanup) after a crash here: built again from the release
        if (!existsSync(baseTree(env))) await buildBase(host, env);
        accept(env, join(env.dir, 'passing'));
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
  const flakes = flakeWords(report.flakes).join('; ');
  const later = named(report.deferred);
  return [
    words && `${words}, tested on this machine`,
    holds && `held back: ${holds}`,
    flakes && `not the upgrades': ${flakes}`,
    later && `next run: ${later}${notes.length ? ` (${notes.join('; ')})` : ''}`,
  ]
    .filter(Boolean)
    .join(' · ');
}
