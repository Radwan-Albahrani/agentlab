import { expect, test } from 'bun:test';
import { reached, select } from './affected.ts';

const ws = [
  { name: '@agentlab/files', dir: 'packages/files', deps: [] },
  { name: '@agentlab/contracts', dir: 'packages/contracts', deps: [] },
  { name: '@agentlab/queue', dir: 'packages/queue', deps: ['@agentlab/contracts'] },
  { name: '@agentlab/hub', dir: 'apps/hub', deps: ['@agentlab/queue', '@agentlab/files'] },
  { name: '@agentlab/gate', dir: 'apps/gate', deps: ['@agentlab/contracts'] },
  { name: '@agentlab/host', dir: 'apps/host', deps: ['@agentlab/files'] },
];

test('a change reaches its member and every member that depends on it, transitively', () => {
  expect([...reached(ws, new Set(['packages/contracts']))].sort()).toEqual([
    'apps/gate',
    'apps/hub',
    'packages/contracts',
    'packages/queue',
  ]);
  expect([...reached(ws, new Set(['apps/gate']))]).toEqual(['apps/gate']);
});

test('a member change runs the tests it reaches, without the web app or the image builds', () => {
  const s = select(['packages/files/src/index.ts'], ws);
  expect(s.tests).toBe('apps/host apps/hub packages/files');
  expect(s.web).toBe(false);
  expect(s.e2e).toBe(true); // the hub depends on files
  expect(s.images).toEqual([]);
  expect(select(['apps/gate/src/main.ts'], ws).e2e).toBe(false);
});

test('the lint checks the members a change reaches and scripts/, never for the web app, a test fixture or docs', () => {
  expect(select(['packages/files/src/index.ts'], ws).lint).toBe('apps/host apps/hub packages/files scripts');
  expect(select(['scripts/boundaries.ts'], ws).lint).toBe('scripts');
  for (const f of ['hub/web/src/api/types.ts', 'cluster.example.json', 'host/install', 'docs/architecture.md'])
    expect(select([f], ws).lint).toBe('');
  expect(select(['bun.lock'], ws).lint).toBe('all');
});

test('an image builds when how it builds changes: its Dockerfile, its own inputs, or what any member installs', () => {
  expect(select(['apps/gate/Dockerfile'], ws).images).toEqual(['apps/gate']);
  expect(select(['apps/channels/Dockerfile'], ws).images).toEqual(['apps/channels']);
  expect(select(['apps/companion/launcher/launcher.ts'], ws).images).toEqual(['apps/companion']);
  expect(select(['hub/web/package.json'], ws).images).toEqual(['apps/hub']);
  expect(select(['host/valkey/Dockerfile'], ws).images).toEqual(['image']);
  expect(select(['apps/host/package.json'], ws).images).toHaveLength(6);
});

test('a file outside the members that a test may read runs every test', () => {
  for (const f of ['cluster.example.json', 'host/install', 'skills/agentlab/references/access.md', 'cli/agentctl'])
    expect(select([f], ws).tests).toBe('all');
});

test('the CI, the toolchain and the root configs run everything', () => {
  for (const f of ['.github/workflows/ci.yml', 'bun.lock', 'scripts/test-guard.ts', 'tsconfig.json', '.bun-version']) {
    const s = select([f], ws);
    expect([s.tests, s.web, s.e2e, s.shell, s.images.length]).toEqual(['all', true, true, true, 6]);
  }
});

test("the web app runs its own checks, the hub's tests (they read its API types) and the browser", () => {
  const s = select(['hub/web/src/api/types.ts'], ws);
  expect(s.tests).toBe('apps/hub');
  expect([s.web, s.e2e]).toEqual([true, true]);
  expect(s.images).toEqual([]);
});

test('the browser specs run only the browser suite; docs run nothing', () => {
  const e2e = select(['hub/web/e2e/app.spec.ts'], ws);
  expect([e2e.tests, e2e.web, e2e.e2e, e2e.images]).toEqual(['', false, true, []]);
  const docs = select(['docs/architecture.md', 'README.md'], ws);
  expect([docs.tests, docs.web, docs.e2e, docs.shell, docs.images]).toEqual(['', false, false, false, []]);
});

test('a shell script runs shellcheck and, outside the members, every test', () => {
  const s = select(['image/agent-git'], ws);
  expect([s.shell, s.tests, s.images]).toEqual([true, 'all', ['image']]);
});
