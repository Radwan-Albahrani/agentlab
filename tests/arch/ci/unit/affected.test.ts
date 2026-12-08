import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { dependencyDirs, reached, select, upgrade, type Reader } from '../../../../scripts/ci/affected.ts';

const temp: string[] = [];
afterAll(() => {
  for (const d of temp) rmSync(d, { recursive: true, force: true });
});

const ws = [
  { name: '@agentlab/files', dir: 'packages/files', deps: [] },
  { name: '@agentlab/core', dir: 'packages/core', deps: [] },
  { name: '@agentlab/queue', dir: 'packages/queue', deps: ['@agentlab/core'] },
  { name: '@agentlab/hub', dir: 'apps/hub', deps: ['@agentlab/queue', '@agentlab/files'] },
  { name: '@agentlab/gate', dir: 'apps/gate', deps: ['@agentlab/core'] },
  { name: '@agentlab/host', dir: 'apps/host', deps: ['@agentlab/files'] },
  { name: '@agentlab/ui', dir: 'packages/ui', deps: [] },
  { name: '@agentlab/web', dir: 'apps/web', deps: ['@agentlab/core', '@agentlab/ui'] },
];

test('a change reaches its member and every member that depends on it, transitively', () => {
  expect([...reached(ws, new Set(['packages/core']))].sort()).toEqual([
    'apps/gate',
    'apps/hub',
    'apps/web',
    'packages/core',
    'packages/queue',
  ]);
  expect([...reached(ws, new Set(['apps/gate']))]).toEqual(['apps/gate']);
});

// the test folders under tests/: one per member that has tests, and the scripts' own
const TESTS = ['tests/arch', 'tests/core', 'tests/files', 'tests/gate', 'tests/host', 'tests/hub', 'tests/queue'];

test('a member change runs the test folders it reaches, without the web app or the image builds', () => {
  const s = select(['packages/files/src/index.ts'], ws, TESTS);
  expect(s.tests).toBe('tests/files tests/host tests/hub');
  expect(s.web).toBe(false);
  expect(s.e2e).toBe(true); // the hub depends on files
  expect(s.images).toEqual([]);
  expect(select(['apps/gate/src/main.ts'], ws, TESTS).e2e).toBe(false);
  // a member without tests runs none
  expect(select(['packages/ui/src/marks.tsx'], ws, TESTS).tests).toBe('');
});

test('a member in a nested folder (the kernel) is a member like the rest', () => {
  const kernel = [...ws, { name: '@agentlab/changes', dir: 'packages/kernel/changes', deps: ['@agentlab/core'] }];
  const hub = kernel.map((m) => (m.dir === 'apps/hub' ? { ...m, deps: [...m.deps, '@agentlab/changes'] } : m));
  expect(select(['packages/kernel/changes/src/table.ts'], hub, [...TESTS, 'tests/changes']).tests).toBe(
    'tests/changes tests/hub',
  );
});

test('the lint checks the members a change reaches and scripts/, never for the web app, a test fixture or docs', () => {
  expect(select(['packages/files/src/index.ts'], ws).lint).toBe('apps/host apps/hub packages/files scripts');
  expect(select(['scripts/boundaries.ts'], ws).lint).toBe('scripts');
  expect(select(['scripts/boundaries.ts'], ws, TESTS).lint).toBe('scripts tests/arch');
  for (const f of ['apps/web/src/api/client.ts', 'cluster.example.json', 'host/install', 'docs/architecture.md'])
    expect(select([f], ws).lint).toBe('');
  expect(select(['tests/web/inbox/unit/NeedsYou.test.tsx'], ws).lint).toBe('');
  // a contract the web app reads: the members it reaches, but not the web app, which the web part lints
  expect(select(['packages/core/src/hub.ts'], ws).lint).toBe('apps/gate apps/hub packages/core packages/queue scripts');
  expect(select(['bun.lock'], ws).lint).toBe('all');
});

test('a member’s tests under tests/ run and lint with it, and a change to them alone reaches only them', () => {
  const testDirs = ['tests/core', 'tests/hub'];
  const s = select(['packages/core/src/ids.ts'], ws, testDirs);
  expect(s.tests).toBe('tests/core tests/hub');
  expect(s.lint).toBe('apps/gate apps/hub packages/core packages/queue scripts tests/core tests/hub');
  const t = select(['tests/hub/screens/unit/screens.test.ts'], ws, testDirs);
  expect(t.tests).toBe('tests/hub');
  expect(t.lint).toBe('tests/hub');
  expect(t.e2e).toBe(false);
  // the scripts' own tests alone reach only them
  expect(select(['tests/arch/ci/unit/deal.test.ts'], ws, TESTS).tests).toBe('tests/arch');
  // the harness every test loads reaches every test; a folder no member is named after is outside every member
  expect(select(['tests/support/guard.ts'], ws, testDirs).tests).toBe('all');
  expect(select(['tests/other/x/unit/x.test.ts'], ws, testDirs).tests).toBe('all');
});

test('an image builds when how it builds changes: its Dockerfile, its own inputs, or what any member installs', () => {
  expect(select(['apps/gate/Dockerfile'], ws).images).toEqual(['apps/gate']);
  expect(select(['apps/channels/Dockerfile'], ws).images).toEqual(['apps/channels']);
  expect(select(['apps/companion/launcher/launcher.ts'], ws).images).toEqual(['apps/companion']);
  expect(select(['host/valkey/Dockerfile'], ws).images).toEqual(['image']);
  // the runtime-only images (the code is a release) are built for their Dockerfile alone: an install is tried by the
  // release the channels live test builds
  expect(select(['apps/web/vite.config.ts'], ws).images).toEqual([]);
  expect(select(['apps/host/package.json'], ws).images).toEqual(['image', 'apps/companion', 'apps/channels']);
  // the web app installs from the one lockfile with the rest: its manifest is every install's
  expect(select(['apps/web/package.json'], ws).images).toEqual(['image', 'apps/companion', 'apps/channels']);
});

test('the channels image, run against its far ends, builds for any change that reaches the channels service', () => {
  const withChannels = [
    ...ws,
    { name: '@agentlab/chat-adapters', dir: 'packages/chat-adapters', deps: [] },
    { name: '@agentlab/channels', dir: 'apps/channels', deps: ['@agentlab/chat-adapters'] },
  ];
  expect(select(['packages/chat-adapters/src/slack/transport.ts'], withChannels).images).toEqual(['apps/channels']);
  expect(select(['apps/channels/src/actor.ts'], withChannels).images).toEqual(['apps/channels']);
  expect(select(['apps/gate/src/main.ts'], withChannels).images).toEqual([]);
});

test('a file outside the members that a test may read runs every test', () => {
  for (const f of ['cluster.example.json', 'host/install', 'skills/agentlab/references/access.md', 'cli/agentctl'])
    expect(select([f], ws).tests).toBe('all');
});

test('the CI, the toolchain and the root configs run everything', () => {
  const roots = ['.github/workflows/ci.yml', 'bun.lock', 'tests/support/guard.ts', 'tsconfig.json', '.bun-version'];
  for (const f of [...roots, 'scripts/lint/agentlab-plugin.ts']) {
    const s = select([f], ws);
    expect([s.tests, s.web, s.e2e, s.shell, s.images.length]).toEqual(['all', true, true, true, 6]);
  }
});

test("the web app runs its own checks, the hub's tests (they read its fixtures) and the browser", () => {
  const s = select(['apps/web/src/api/client.ts'], ws, TESTS);
  expect(s.tests).toBe('tests/hub');
  expect([s.web, s.e2e]).toEqual([true, true]);
  expect(s.images).toEqual([]);
});

test('the design system and the web lint config run the web checks only; the design system the browser too', () => {
  const ui = select(['packages/ui/src/marks.tsx'], ws);
  expect([ui.tests, ui.lint, ui.web, ui.e2e, ui.images]).toEqual(['', '', true, true, []]);
  const config = select(['.oxlintrc.web.json'], ws);
  expect([config.tests, config.lint, config.web, config.e2e, config.images]).toEqual(['', '', true, false, []]);
});

test("the web app's checks also run for a change that reaches the contracts it reads", () => {
  const s = select(['packages/core/src/hub.ts'], ws, TESTS);
  expect([s.web, s.e2e]).toEqual([true, true]);
  expect(s.tests).toBe('tests/core tests/gate tests/hub tests/queue');
  expect(select(['packages/files/src/index.ts'], ws).web).toBe(false);
});

test('the browser specs run the browser suite and the web checks (they type and lint them); docs run nothing', () => {
  const e2e = select(['tests/web/docket/e2e/docket.spec.ts'], ws);
  expect([e2e.tests, e2e.web, e2e.e2e, e2e.images]).toEqual(['', true, true, []]);
  expect(select(['tests/web/support/e2e.ts'], ws).e2e).toBe(true);
  const unit = select(['tests/web/inbox/unit/NeedsYou.test.tsx', 'tests/ui/theme/unit/theme.test.ts'], ws);
  expect([unit.tests, unit.web, unit.e2e, unit.images]).toEqual(['', true, false, []]);
  const docs = select(['docs/architecture.md', 'README.md'], ws);
  expect([docs.tests, docs.web, docs.e2e, docs.shell, docs.images]).toEqual(['', false, false, false, []]);
});

test('a shell script runs shellcheck and, outside the members, every test', () => {
  const s = select(['image/agent-git'], ws);
  expect([s.shell, s.tests, s.images]).toEqual([true, 'all', ['image']]);
});

// --- dependency commits ---

const VERSIONS = {
  images: { bark: 'finab/bark-server:v2.3.9', valkey: 'valkey/valkey:9.2.0-alpine' },
  builds: { node: 'node:26.13.1-bookworm' },
};
const ROOT_MANIFEST = {
  name: 'agentlab',
  workspaces: ['packages/*', 'packages/kernel/*', 'apps/*'],
  devDependencies: { '@types/bun': '1.4.5', 'oxlint-tsgolint': '7.0.2008' },
};
const BEFORE: Record<string, string> = {
  'versions.json': JSON.stringify(VERSIONS),
  'package.json': JSON.stringify(ROOT_MANIFEST),
  'packages/core/package.json': JSON.stringify({ name: '@agentlab/core', dependencies: { zod: '4.6.7' } }),
  'bun.lock': '{}',
  '.bun-version': '1.4.5',
};
const VALKEY = ['tests/host', 'tests/queue'];

// The change: BEFORE with `after` written over it; its diff is the files `after` changes.
function commit(after: Record<string, string>) {
  const read: Reader = (at, path) => (at === 'after' ? (after[path] ?? BEFORE[path]) : BEFORE[path]);
  return upgrade(Object.keys(after), read, ws, VALKEY, TESTS);
}
const pin = (kind: 'images' | 'builds', name: string, to: string) => ({
  'versions.json': JSON.stringify({ ...VERSIONS, [kind]: { ...VERSIONS[kind], [name]: to } }),
});
const tools = (devDependencies: Record<string, string>) => ({
  'package.json': JSON.stringify({ ...ROOT_MANIFEST, devDependencies }),
});
const none = { tests: '', lint: '', web: false, e2e: false, shell: false, images: [] };

test('a notification server’s image pin runs the stacks’ render tests alone', () => {
  expect(commit(pin('images', 'bark', 'finab/bark-server:v2.4.0'))).toEqual({ ...none, tests: 'tests/agentctl' });
});

test('Valkey’s pin also runs the agent image and the tests on a real Valkey; a build pin the agent image', () => {
  expect(commit(pin('images', 'valkey', 'valkey/valkey:9.2.1-alpine'))).toEqual({
    ...none,
    tests: 'tests/agentctl tests/host tests/queue',
    images: ['image'],
  });
  expect(commit(pin('builds', 'node', 'node:26.14.0-bookworm'))).toEqual({
    ...none,
    tests: 'tests/agentctl',
    images: ['image'],
  });
});

test('a member’s package runs what select() gives its manifest: the members it reaches, the lint, every image', () => {
  const zod = commit({
    'packages/core/package.json': JSON.stringify({ name: '@agentlab/core', dependencies: { zod: '4.7.0' } }),
    'bun.lock': '{"zod": "4.7.0"}',
  });
  expect(zod).toEqual(select(['packages/core/package.json'], ws, TESTS));
  expect(zod.tests).toBe('tests/core tests/gate tests/hub tests/queue');
});

test('a root tool only the linter runs runs the lints alone; the browser suite’s its checks; another every test', () => {
  const lints = { ...none, lint: 'all', web: true };
  expect(commit(tools({ '@types/bun': '1.4.5', 'oxlint-tsgolint': '7.0.2009' }))).toEqual(lints);
  expect(commit(tools({ '@types/bun': '1.4.6', 'oxlint-tsgolint': '7.0.2008' }))).toEqual({ ...lints, tests: 'all' });
  const playwright = { ...ROOT_MANIFEST.devDependencies, '@playwright/test': '1.65.0' };
  expect(commit(tools(playwright))).toEqual({ ...none, web: true, e2e: true });
});

test('a new Bun, a lock moved with no manifest, or more than versions moved in a keyed file runs everything', () => {
  const everything = select(['bun.lock'], ws, TESTS);
  expect(commit({ '.bun-version': '1.4.6' })).toEqual(everything);
  expect(commit({ 'bun.lock': '{"moved": true}' })).toEqual(everything);
  expect(commit({ 'package.json': JSON.stringify({ ...ROOT_MANIFEST, scripts: { x: 'y' } }) })).toEqual(everything);
  expect(commit({ 'versions.json': JSON.stringify({ ...VERSIONS, other: {} }) })).toEqual(everything);
  expect(commit({ '.github/workflows/ci.yml': 'x', ...pin('builds', 'node', 'n') })).toEqual(everything);
});

test('a change between two trees (the host’s base and a candidate) is read the same way, Valkey’s users found', () => {
  const tree = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'affected-'));
    temp.push(root);
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return root;
  };
  const files = {
    ...BEFORE,
    'packages/queue/package.json': JSON.stringify({ name: '@agentlab/queue', dependencies: { bullmq: '6.7.10' } }),
    'packages/queue/src/testing.ts': "process.env['AGENTLAB_TEST_QUEUE']",
    'tests/queue/jobs/unit/jobs.test.ts': '',
    'apps/host/package.json': JSON.stringify({ name: '@agentlab/host', dependencies: { '@agentlab/queue': '*' } }),
    'tests/host/jobs/integration/jobs.test.ts': "process.env['AGENTLAB_TEST_QUEUE']",
    'tests/core/ids/unit/ids.test.ts': '',
  };
  const before = tree(files);
  expect(dependencyDirs(before, tree(files))).toEqual(none);
  const contracts = JSON.stringify({ name: '@agentlab/core', dependencies: { zod: '4.7.0' } });
  expect(dependencyDirs(before, tree({ ...files, 'packages/core/package.json': contracts })).tests).toBe('tests/core');
  // a test folder on a real Valkey: its own tests read the socket, or the member it tests does
  const valkey = dependencyDirs(before, tree({ ...files, ...pin('images', 'valkey', 'valkey/valkey:9.2.1-alpine') }));
  expect(valkey.tests).toBe('tests/agentctl tests/host tests/queue');
  const queue = JSON.stringify({ name: '@agentlab/queue', dependencies: { bullmq: '6.8.0' } });
  expect(dependencyDirs(before, tree({ ...files, 'packages/queue/package.json': queue })).tests).toBe(
    'tests/host tests/queue',
  );
});
