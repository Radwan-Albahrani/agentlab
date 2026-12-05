// What a change can reach, so its checks run only that: a pull request's diff, or a dependency commit's (deps/**, the
// host's deps-upgrade job) against its parent; a merge group and main run everything.
// Usage: bun scripts/ci/affected.ts [base | --deps]   (base: the PR's base branch; --deps: HEAD is a dependency commit;
// neither means everything). Prints one line per output and appends them to $GITHUB_OUTPUT:
//   tests   the workspace folders whose tests run ("all", or a space-separated list, or "" for none)
//   lint    the workspace folders the type-aware lint checks, the same way (a file's lint reads its imports' types)
//   web     the web app's checks (hub/web)          e2e     the browser suite        shell   shellcheck
//   images  a JSON list of the images to build
// Imports between workspace members follow their package.json (scripts/boundaries.ts holds every import to it), so a
// change in a member reaches every member that depends on it. A test that reads a file outside its own folder
// (cluster.example.json, host/, cli/, the web app's types...) is why any change outside apps/<x>/ and packages/<x>/
// selects every test: those reads are invisible to the graph.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');
const IMAGES = ['image', 'apps/gate', 'apps/hub', 'apps/docket', 'apps/companion', 'apps/channels'] as const;

export interface Member {
  name: string;
  dir: string;
  deps: string[];
}

function members(): Member[] {
  const out: Member[] = [];
  for (const top of ['packages', 'apps']) {
    for (const entry of readdirSync(join(ROOT, top)).sort()) {
      const manifest = join(ROOT, top, entry, 'package.json');
      if (!existsSync(manifest)) continue;
      const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
        name: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((d) =>
        d.startsWith('@agentlab/'),
      );
      out.push({ name: pkg.name, dir: `${top}/${entry}`, deps });
    }
  }
  return out;
}

// The members a change in `changed` reaches: those members and every member that depends on one, transitively.
export function reached(all: Member[], changed: Set<string>): Set<string> {
  const byName = new Map(all.map((m) => [m.name, m]));
  const hit = new Set(changed);
  let grew = true;
  while (grew) {
    grew = false;
    for (const m of all) {
      if (hit.has(m.dir)) continue;
      if (m.deps.some((d) => hit.has(byName.get(d)?.dir ?? ''))) {
        hit.add(m.dir);
        grew = true;
      }
    }
  }
  return hit;
}

export interface Selection {
  tests: string;
  lint: string;
  web: boolean;
  e2e: boolean;
  shell: boolean;
  images: string[];
}

const EVERYTHING: Selection = { tests: 'all', lint: 'all', web: true, e2e: true, shell: true, images: [...IMAGES] };

// Files whose change can reach anything: the toolchain, the CI itself and the root configs.
const GLOBAL = [
  /^\.github\//,
  /^scripts\/(ci\/|test-guard\.ts|test-watch\.ts|check\.sh)/,
  /^(package\.json|bun\.lock|bunfig\.toml|tsconfig\.json|\.oxlintrc\.json|\.bun-version|versions\.json|\.dockerignore)$/,
];

export function select(files: string[], all: Member[]): Selection {
  if (files.some((f) => GLOBAL.some((g) => g.test(f)))) return EVERYTHING;
  const dirs = new Set(all.map((m) => m.dir));
  const memberOf = (f: string) => f.split('/').slice(0, 2).join('/');
  const webApp = (f: string) => f.startsWith('hub/web/') && !f.startsWith('hub/web/e2e/');
  // the hub's tests hold the web app's API types to the contracts; the browser suite is the e2e output's
  const outside = files.filter((f) => !dirs.has(memberOf(f)) && !webApp(f) && !f.startsWith('hub/web/e2e/'));
  const inMembers = new Set(files.map(memberOf).filter((d) => dirs.has(d)));
  if (files.some(webApp)) inMembers.add('apps/hub');
  const hit = reached(all, inMembers);
  // anything else outside the members (scripts/, host/, cli/, image/, skills/...) may be read by a test: all of them
  const tests = outside.some((f) => !/^(docs\/|[^/]+\.md$)/.test(f)) ? 'all' : [...hit].sort().join(' ');
  // the lint reads only imports: the members a member change reaches, and scripts/ (it imports members) with any
  const changed = new Set(files.map(memberOf).filter((d) => dirs.has(d)));
  const linted = [...reached(all, changed)];
  if (linted.length || files.some((f) => f.startsWith('scripts/') && /\.tsx?$/.test(f))) linted.push('scripts');
  const lint = linted.sort().join(' ');
  const web = files.some(webApp);
  const e2e = files.some((f) => f.startsWith('hub/')) || ['apps/hub', 'apps/docket'].some((d) => hit.has(d));
  const shell = files.some(
    (f) => !f.endsWith('.ts') && !f.endsWith('.tsx') && !f.endsWith('.md') && !f.endsWith('.json'),
  );
  // An image is built for what changes how it builds: its Dockerfile, what it installs from (a member's package.json),
  // and its own build inputs. Source alone builds the same steps, which typecheck and the tests check here; the merge
  // queue builds every image anyway. The browser suite builds the hub's and Docket's images whenever it runs.
  const installs = files.some((f) => dirs.has(memberOf(f)) && f.endsWith('/package.json'));
  const own: Record<(typeof IMAGES)[number], (f: string) => boolean> = {
    image: (f) => f.startsWith('image/') || f.startsWith('host/valkey/'),
    'apps/gate': (f) => f === 'apps/gate/Dockerfile',
    'apps/hub': (f) =>
      f === 'apps/hub/Dockerfile' || /^hub\/web\/(package\.json|bun\.lock|bunfig\.toml|vite\.config\.ts)$/.test(f),
    'apps/docket': (f) => f === 'apps/docket/Dockerfile',
    'apps/companion': (f) =>
      f === 'apps/companion/Dockerfile' ||
      f.startsWith('apps/companion/launcher/') ||
      f === 'apps/agentctl/src/prebuild.ts',
    'apps/channels': (f) => f === 'apps/channels/Dockerfile',
  };
  // the channels image is also run against its far ends (apps/channels/test/live): built for any change that reaches it
  const live = (img: (typeof IMAGES)[number]) => img === 'apps/channels' && hit.has(img);
  const images = IMAGES.filter((img) => installs || files.some(own[img]) || live(img));
  return { tests, lint, web, e2e, shell, images };
}

// --- dependency commits -------------------------------------------------------------------------------------------
// A dependency commit moves versions in the files that select() treats as reaching anything (versions.json, the root
// package.json, bun.lock, .bun-version); read key by key, each reaches less:
// - a new Bun, a lock moved with no manifest, or anything but a version moved in them: everything;
// - an image pin in versions.json: the stacks' render tests (apps/agentctl, they read every pin); Valkey's also the
//   agent image and the tests that run on a real Valkey; a build pin: the render tests and the agent image;
// - a root tool only the linter runs: the workspace lint; any other root package: every test and the workspace lint.
// The rest of the commit (members' and the web app's manifests) goes through select(). `CI-Job: <kind>` lines (a red
// job's rerun and control, apps/host/src/deps) narrow it all to the job kinds they name.

const LINT_ONLY = new Set(['oxlint', 'oxlint-tsgolint']);
const RENDERS = 'apps/agentctl';
const KEYED = new Set(['versions.json', 'package.json', 'bun.lock', '.bun-version']);

// A file at the commit's parent ('before') or at the commit ('after'); undefined where it does not exist.
export type Reader = (at: 'before' | 'after', path: string) => string | undefined;

const NOTHING: Selection = { tests: '', lint: '', web: false, e2e: false, shell: false, images: [] };

const folders = (list: string): string[] => list.split(' ').filter(Boolean);

function union(a: Selection, b: Selection): Selection {
  const merge = (x: string, y: string): string =>
    x === 'all' || y === 'all' ? 'all' : [...new Set([...folders(x), ...folders(y)])].sort().join(' ');
  return {
    tests: merge(a.tests, b.tests),
    lint: merge(a.lint, b.lint),
    web: a.web || b.web,
    e2e: a.e2e || b.e2e,
    shell: a.shell || b.shell,
    images: IMAGES.filter((i) => a.images.includes(i) || b.images.includes(i)),
  };
}

const parsed = (text: string | undefined): Record<string, unknown> =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const table = (value: unknown): Record<string, string> =>
  typeof value === 'object' && value !== null ? (value as Record<string, string>) : {};

const moved = (was: Record<string, string>, now: Record<string, string>): string[] =>
  [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((k) => was[k] !== now[k]);

// Whether two JSON objects differ in anything but the tables named.
function otherThan(was: Record<string, unknown>, now: Record<string, unknown>, tables: string[]): boolean {
  const rest = (o: Record<string, unknown>) =>
    JSON.stringify(
      Object.entries(o)
        .filter(([k]) => !tables.includes(k))
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  return rest(was) !== rest(now);
}

// What the versions moved in the keyed files reach, or everything.
function keyed(files: string[], read: Reader, valkey: string[]): Selection {
  const changed = (path: string) => files.includes(path) && read('before', path) !== read('after', path);
  if (changed('.bun-version')) return EVERYTHING;
  let out = NOTHING;
  const add = (more: Partial<Selection>) => {
    out = union(out, { ...NOTHING, ...more });
  };
  if (changed('versions.json')) {
    const was = parsed(read('before', 'versions.json'));
    const now = parsed(read('after', 'versions.json'));
    if (otherThan(was, now, ['images', 'builds'])) return EVERYTHING;
    const images = moved(table(was['images']), table(now['images']));
    if (images.length) add({ tests: RENDERS });
    if (images.includes('valkey')) add({ tests: [RENDERS, ...valkey].join(' '), images: ['image'] });
    if (moved(table(was['builds']), table(now['builds'])).length) add({ tests: RENDERS, images: ['image'] });
  }
  if (changed('package.json')) {
    const was = parsed(read('before', 'package.json'));
    const now = parsed(read('after', 'package.json'));
    if (otherThan(was, now, ['dependencies', 'devDependencies'])) return EVERYTHING;
    const versions = (m: Record<string, unknown>) => ({ ...table(m['dependencies']), ...table(m['devDependencies']) });
    const tools = moved(versions(was), versions(now));
    if (tools.length) add({ lint: 'all' });
    if (tools.some((t) => !LINT_ONLY.has(t))) add({ tests: 'all' });
  }
  // a lock that moved with no manifest moving is none of the upgrade's: everything
  if (changed('bun.lock') && !files.some((f) => f.endsWith('package.json') && changed(f))) return EVERYTHING;
  return out;
}

// The job kinds CI-Job lines name (apps/host/src/deps/ci.ts's jobKind), keeping only their part of the selection.
function narrowed(s: Selection, kinds: Set<string>): Selection {
  return {
    tests: kinds.has('tests') ? s.tests : '',
    lint: kinds.has('lint (workspace)') ? s.lint : '',
    web: s.web && ['lint (web)', 'web', 'build'].some((k) => kinds.has(k)),
    e2e: s.e2e && kinds.has('browser'),
    shell: s.shell && kinds.has('types'),
    images: s.images.filter((i) => kinds.has(`image (${i})`)),
  };
}

// What a dependency commit reaches: `files` (its diff against its parent) read through `read`, `valkey` the members
// whose tests run on a real Valkey, `message` the commit's.
export function upgrade(files: string[], read: Reader, all: Member[], valkey: string[], message: string): Selection {
  const picked = union(
    keyed(files, read, valkey),
    select(
      files.filter((f) => !KEYED.has(f)),
      all,
    ),
  );
  const kinds = new Set([...message.matchAll(/^CI-Job: (.+)$/gm)].map((m) => (m[1] ?? '').trim()));
  return kinds.size ? narrowed(picked, kinds) : picked;
}

const git = (...args: string[]): string => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });

const lines = (out: string): string[] => out.split('\n').filter(Boolean);

function changedFiles(base: string): string[] {
  return lines(git('diff', '--name-only', `origin/${base}...HEAD`));
}

// HEAD as a dependency commit: its diff against its parent, both sides readable, and its message.
function dependencyCommit(): Selection {
  const read: Reader = (at, path) => {
    try {
      return git('show', `${at === 'before' ? 'HEAD^' : 'HEAD'}:${path}`);
    } catch {
      return undefined; // not in that commit
    }
  };
  let valkey: string[] = [];
  try {
    const users = lines(git('grep', '-l', 'AGENTLAB_TEST_QUEUE', '--', 'apps', 'packages'));
    valkey = [...new Set(users.map((f) => f.split('/').slice(0, 2).join('/')))];
  } catch {
    // none: git grep exits 1
  }
  return upgrade(
    lines(git('diff', '--name-only', 'HEAD^', 'HEAD')),
    read,
    members(),
    valkey,
    git('log', '-1', '--format=%B'),
  );
}

if (import.meta.main) {
  const base = process.argv[2] ?? '';
  const deps = base === '--deps';
  const files = base && !deps ? changedFiles(base) : [];
  let picked = EVERYTHING;
  if (deps) picked = dependencyCommit();
  else if (base) picked = select(files, members());
  const lines = [
    `tests=${picked.tests}`,
    `lint=${picked.lint}`,
    `web=${picked.web}`,
    `e2e=${picked.e2e}`,
    `shell=${picked.shell}`,
    `images=${JSON.stringify(picked.images)}`,
  ];
  let said = 'everything (no base: not a pull request or a dependency commit)';
  if (deps) said = 'a dependency commit, against its parent';
  else if (base) said = `${files.length} changed file(s) against ${base}`;
  console.log(said);
  for (const l of lines) console.log(`  ${l}`);
  if (process.env['GITHUB_OUTPUT']) appendFileSync(process.env['GITHUB_OUTPUT'], `${lines.join('\n')}\n`);
}
