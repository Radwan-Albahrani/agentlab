import { afterEach, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { everything, plan } from './affected.ts';

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const manifest = (name: string, deps: Record<string, string> = {}): string =>
  JSON.stringify({ name, dependencies: deps }, null, 2);

const VERSIONS = {
  images: { bark: 'finab/bark-server:v2.3.9', valkey: 'valkey/valkey:9.2.0-alpine' },
  builds: { node: 'node:26.13.1-bookworm' },
};

// A workspace like agentlab's: the contracts package under the hub and Docket, the queue under the host.
function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'affected-'));
  made.push(root);
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ devDependencies: { '@types/bun': '1.4.5', 'oxlint-tsgolint': '7.0.2008' } }),
    'packages/contracts/package.json': manifest('@agentlab/contracts', { zod: '4.6.7' }),
    'packages/queue/package.json': manifest('@agentlab/queue', { bullmq: '6.7.10' }),
    'apps/hub/package.json': manifest('@agentlab/hub', { '@agentlab/contracts': 'workspace:*', fastify: '5.12.8' }),
    'apps/docket/package.json': manifest('@agentlab/docket', { '@agentlab/contracts': 'workspace:*' }),
    'apps/host/package.json': manifest('@agentlab/host', { '@agentlab/queue': 'workspace:*' }),
    'apps/host/test/queue.test.ts': "const socket = process.env['AGENTLAB_TEST_QUEUE'];\n",
    'apps/agentctl/package.json': manifest('@agentlab/agentctl'),
    'versions.json': `${JSON.stringify(VERSIONS, null, 2)}\n`,
    '.bun-version': '1.4.5\n',
    'bun.lock': '{}\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

// The parent's tree, then `change` applied to the commit's.
function commit(change: (root: string) => void): { root: string; before: string } {
  const before = workspace();
  const root = mkdtempSync(join(tmpdir(), 'affected-'));
  made.push(root);
  cpSync(before, root, { recursive: true });
  change(root);
  return { root, before };
}

const pin = (kind: 'images' | 'builds', name: string, to: string) => (root: string) => {
  const v = structuredClone(VERSIONS) as { images: Record<string, string>; builds: Record<string, string> };
  v[kind][name] = to;
  writeFileSync(join(root, 'versions.json'), `${JSON.stringify(v, null, 2)}\n`);
};

const none = { checks: [], tests: [], browser: false, images: [] };

test('pull requests, main and any other branch run everything; so does a deps commit with no parent', () => {
  const root = workspace();
  const all = everything(root);
  expect(all).toEqual({
    checks: ['types', 'shell', 'hub'],
    tests: ['apps/agentctl', 'apps/docket', 'apps/host', 'apps/hub', 'packages/contracts', 'packages/queue', 'scripts'],
    browser: true,
    images: ['image', 'apps/gate', 'apps/hub', 'apps/docket', 'apps/companion'],
  });
  expect(plan(root, 'main', '')).toEqual(all);
  expect(plan(root, '123/merge', '')).toEqual(all);
  expect(plan(root, 'deps/2026-12-05-ffdffeb6', '')).toEqual(all);
});

test('a notification server’s image runs the stacks’ render tests alone: never the hub browser or the TS suites', () => {
  const { root, before } = commit(pin('images', 'bark', 'finab/bark-server:v2.4.0'));
  expect(plan(root, 'deps/2026-12-05-ffdffeb6', 'build(deps): bark v2.4.0', before)).toEqual({
    ...none,
    tests: ['apps/agentctl'],
  });
});

test('Valkey’s image also runs the agent image and every test folder on a real Valkey; a build pin the agent image', () => {
  const valkey = commit(pin('images', 'valkey', 'valkey/valkey:9.2.1-alpine'));
  expect(plan(valkey.root, 'deps/x', '', valkey.before)).toEqual({
    ...none,
    tests: ['apps/agentctl', 'apps/host'],
    images: ['image'],
  });
  const node = commit(pin('builds', 'node', 'node:26.14.0-bookworm'));
  expect(plan(node.root, 'deps/x', '', node.before)).toEqual({ ...none, tests: ['apps/agentctl'], images: ['image'] });
});

test('a package runs the type check and what imports it: its member and the members depending on that one', () => {
  const zod = commit((root) => {
    writeFileSync(join(root, 'packages/contracts/package.json'), manifest('@agentlab/contracts', { zod: '4.7.0' }));
    writeFileSync(join(root, 'bun.lock'), '{"zod": "4.7.0"}\n');
  });
  expect(plan(zod.root, 'deps/x', '', zod.before)).toEqual({
    checks: ['types', 'hub'],
    tests: ['apps/docket', 'apps/hub', 'packages/contracts'],
    browser: true,
    images: ['apps/hub', 'apps/docket'],
  });
  const bullmq = commit((root) => {
    writeFileSync(join(root, 'packages/queue/package.json'), manifest('@agentlab/queue', { bullmq: '6.8.0' }));
  });
  expect(plan(bullmq.root, 'deps/x', '', bullmq.before)).toEqual({
    ...none,
    checks: ['types'],
    tests: ['apps/host', 'packages/queue'],
  });
});

test('a lint-only tool runs the type check alone; another root tool every test folder too', () => {
  const tsgolint = commit((root) => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@types/bun': '1.4.5', 'oxlint-tsgolint': '7.0.2009' } }),
    );
  });
  expect(plan(tsgolint.root, 'deps/x', '', tsgolint.before)).toEqual({ ...none, checks: ['types'] });
  const types = commit((root) => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@types/bun': '1.4.6', 'oxlint-tsgolint': '7.0.2008' } }),
    );
  });
  expect(plan(types.root, 'deps/x', '', types.before)).toEqual({
    ...none,
    checks: ['types'],
    tests: everything(types.root).tests,
  });
});

test('a new Bun, or a lock moved with no manifest, runs everything', () => {
  const bun = commit((root) => {
    writeFileSync(join(root, '.bun-version'), '1.4.6\n');
  });
  expect(plan(bun.root, 'deps/x', '', bun.before)).toEqual(everything(bun.root));
  const lock = commit((root) => {
    writeFileSync(join(root, 'bun.lock'), '{"moved": true}\n');
  });
  expect(plan(lock.root, 'deps/x', '', lock.before)).toEqual(everything(lock.root));
});

test('CI-Job lines name the jobs exactly (a rerun or a control), whatever the change', () => {
  const { root, before } = commit(() => undefined);
  const message = [
    'build(deps): bark v2.4.0, its red jobs again',
    '',
    'CI-Job: hub browser',
    'CI-Job: check (types)',
    'CI-Job: tests (apps/hub)',
    'CI-Job: build (apps/gate)',
    'CI-Job: tests (apps/nowhere)',
  ].join('\n');
  expect(plan(root, 'deps/x-control', message, before)).toEqual({
    checks: ['types'],
    tests: ['apps/hub'],
    browser: true,
    images: ['apps/gate'],
  });
  expect(plan(root, 'main', message, before)).toEqual(everything(root)); // only deps branches listen to them
});
