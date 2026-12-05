// Which CI jobs a commit runs (.github/workflows/ci.yml's plan job). Pull requests, main and every other branch run
// all of them. A dependency branch (deps/**, the host's deps-upgrade job) runs what its own commit's change can affect:
// - `CI-Job: <job name>` lines in the commit message name the jobs exactly (the job's reruns and controls);
// - a new Bun runs everything;
// - an image pin in versions.json runs the stacks' render tests (apps/agentctl); Valkey's also the agent image and
//   every test folder that runs on a real Valkey; a build pin runs the agent image's build and the render tests;
// - a package moved in a manifest runs the type check (types, lint, format, boundaries) and, for each app or package
//   that lists it or depends on one that does (the workspace's reverse dependencies), its tests, its image and, for
//   the hub and Docket, the browser suite; a tool only the linter runs moves the type check alone.
// Usage: bun scripts/affected.ts <ref> <message file> [<the parent commit's tree>]   prints key=value lines for
// $GITHUB_OUTPUT: checks, tests, images (JSON lists) and browser (true or false).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Plan {
  checks: string[]; // scripts/check.sh parts
  tests: string[]; // test folders
  browser: boolean;
  images: string[];
}

export const CHECK_PARTS = ['types', 'shell', 'hub'];
export const IMAGES = ['image', 'apps/gate', 'apps/hub', 'apps/docket', 'apps/companion'];
// the image each workspace member is built into (the agent image runs Accounts and the agent tools)
const IMAGE_OF: Record<string, string> = {
  'apps/accounts': 'image',
  'apps/agent-tools': 'image',
  'apps/gate': 'apps/gate',
  'apps/hub': 'apps/hub',
  'apps/docket': 'apps/docket',
  'apps/companion': 'apps/companion',
};
const IN_BROWSER = ['apps/hub', 'apps/docket']; // the browser suite runs the hub beside a real Docket
const LINT_ONLY = new Set(['oxlint', 'oxlint-tsgolint']);
const RENDERS = 'apps/agentctl'; // the stacks' render tests, which read every pin

interface Manifest {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const read = (root: string, rel: string): string | undefined =>
  existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : undefined;

const dirsIn = (root: string, top: string): string[] =>
  existsSync(join(root, top))
    ? readdirSync(join(root, top), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => `${top}/${e.name}`)
        .sort()
    : [];

// The workspace's members (apps/*, packages/*) that have a manifest.
const members = (root: string): string[] =>
  [...dirsIn(root, 'packages'), ...dirsIn(root, 'apps')].filter((d) => existsSync(join(root, d, 'package.json')));

export function everything(root: string): Plan {
  return {
    checks: [...CHECK_PARTS],
    tests: [...dirsIn(root, 'apps'), ...dirsIn(root, 'packages'), 'scripts'],
    browser: true,
    images: [...IMAGES],
  };
}

// The jobs CI-Job lines name ("check (types)", "tests (apps/hub)", "hub browser", "build (image)"), of those there are.
export function named(all: Plan, jobs: readonly string[]): Plan {
  const inside = (job: string, word: string): string | undefined => new RegExp(`^${word} \\((.+)\\)$`).exec(job)?.[1];
  return {
    checks: all.checks.filter((c) => jobs.some((j) => inside(j, 'check') === c)),
    tests: all.tests.filter((t) => jobs.some((j) => inside(j, 'tests') === t)),
    browser: all.browser && jobs.includes('hub browser'),
    images: all.images.filter((i) => jobs.some((j) => inside(j, 'build') === i)),
  };
}

const pinsOf = (text: string | undefined): { images: Record<string, string>; builds: Record<string, string> } => {
  const got = (text ? JSON.parse(text) : {}) as { images?: Record<string, string>; builds?: Record<string, string> };
  return { images: got.images ?? {}, builds: got.builds ?? {} };
};

const moved = (was: Record<string, string>, now: Record<string, string>): string[] =>
  [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((k) => was[k] !== now[k]);

const versionsIn = (m: Manifest): Record<string, string> => ({ ...m.dependencies, ...m.devDependencies });

// Test folders whose tests run on a real Valkey (scripts/check.sh hands them its socket).
function onValkey(root: string, folders: readonly string[]): string[] {
  const uses = (dir: string): boolean =>
    readdirSync(join(root, dir), { recursive: true, withFileTypes: true }).some(
      (e) =>
        e.isFile() &&
        e.name.endsWith('.ts') &&
        !e.parentPath.includes('node_modules') &&
        readFileSync(join(e.parentPath, e.name), 'utf8').includes('AGENTLAB_TEST_QUEUE'),
    );
  return folders.filter((f) => existsSync(join(root, f)) && uses(f));
}

// What the change from `before` (the parent commit's tree) to `root` reaches.
export function reach(root: string, before: string): Plan {
  const all = everything(root);
  if (read(root, '.bun-version') !== read(before, '.bun-version')) return all;
  const checks = new Set<string>();
  const tests = new Set<string>();
  const images = new Set<string>();
  let browser = false;

  const was = pinsOf(read(before, 'versions.json'));
  const now = pinsOf(read(root, 'versions.json'));
  for (const name of moved(was.images, now.images)) {
    tests.add(RENDERS);
    if (name === 'valkey') {
      images.add('image');
      for (const f of onValkey(root, all.tests)) tests.add(f);
    }
  }
  if (moved(was.builds, now.builds).length) {
    tests.add(RENDERS);
    images.add('image');
  }

  const manifestOf = (dir: string, rel: string): Manifest => JSON.parse(read(dir, rel) ?? '{}') as Manifest;
  const rootMoved = moved(versionsIn(manifestOf(before, 'package.json')), versionsIn(manifestOf(root, 'package.json')));
  if (rootMoved.length) checks.add('types');
  if (rootMoved.some((n) => !LINT_ONLY.has(n))) for (const t of all.tests) tests.add(t);
  const list = members(root);
  const hit = new Set<string>();
  for (const dir of list) {
    const rel = `${dir}/package.json`;
    if (moved(versionsIn(manifestOf(before, rel)), versionsIn(manifestOf(root, rel))).length) hit.add(dir);
  }
  // a lock that moved with no manifest moving is none of this job's: everything runs
  if (!rootMoved.length && !hit.size && read(root, 'bun.lock') !== read(before, 'bun.lock')) return all;
  // what depends on a member that moved moves with it
  const nameOf = new Map(list.map((d) => [d, manifestOf(root, `${d}/package.json`).name ?? '']));
  for (let grew = true; grew;) {
    grew = false;
    for (const dir of list) {
      if (hit.has(dir)) continue;
      const deps = Object.keys(versionsIn(manifestOf(root, `${dir}/package.json`)));
      if ([...hit].some((h) => deps.includes(nameOf.get(h) ?? ''))) {
        hit.add(dir);
        grew = true;
      }
    }
  }
  if (hit.size) checks.add('types');
  for (const dir of hit) {
    tests.add(dir);
    const image = IMAGE_OF[dir];
    if (image) images.add(image);
    if (IN_BROWSER.includes(dir)) browser = true;
    if (dir === 'apps/hub') checks.add('hub');
  }
  return {
    checks: all.checks.filter((c) => checks.has(c)),
    tests: all.tests.filter((t) => tests.has(t)),
    browser,
    images: all.images.filter((i) => images.has(i)),
  };
}

export function plan(root: string, ref: string, message: string, before?: string): Plan {
  const all = everything(root);
  if (!ref.startsWith('deps/')) return all;
  const jobs = [...message.matchAll(/^CI-Job: (.+)$/gm)].map((m) => (m[1] ?? '').trim());
  if (jobs.length) return named(all, jobs);
  return before ? reach(root, before) : all;
}

if (import.meta.main) {
  const [ref = '', messageFile = '', before] = process.argv.slice(2);
  const got = plan(process.cwd(), ref, messageFile ? readFileSync(messageFile, 'utf8') : '', before);
  process.stdout.write(
    [
      `checks=${JSON.stringify(got.checks)}`,
      `tests=${JSON.stringify(got.tests)}`,
      `browser=${String(got.browser)}`,
      `images=${JSON.stringify(got.images)}`,
      '',
    ].join('\n'),
  );
}
