// The daily dependency upgrade: the 7-day grace per source, the base (main with the accepted overlay), the overlay it
// accepts, and the run decided by CI (a fake GitHub here): attribution before any hold, the bisect that holds back only
// what fails, a run that survives restarts and that a second trigger joins.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Host } from '../src/context.ts';
import type { Ci } from '../src/deps/ci.ts';
import { PUSH_RETRY_MS, type JobResult, type SavedRun } from '../src/deps/machine.ts';
import {
  buildCandidate,
  bunCandidate,
  GRACE_MS,
  imageCandidate,
  npmCandidate,
  type Sources,
} from '../src/deps/sources.ts';
import {
  accept,
  baseTree,
  candidates,
  capped,
  copyDepFiles,
  CI_POLL_MS,
  depsTitle,
  depsUpgrade,
  LEASE_GRACE_MS,
  prepare,
  sandboxed,
  versionsOf,
  type DepsEnv,
  type Report,
} from '../src/deps/upgrade.ts';
import { CHECKS, pinned, type DepsHold as Held } from '@agentlab/releases/held';
import { depsRun, heldUpdates } from '../src/api/server.ts';
import { fakeHost, rejection, type Fake } from './helpers.ts';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const NOW = Date.parse('2026-12-03T00:00:00Z');
const daysAgo = (d: number): string => new Date(NOW - d * 86_400_000).toISOString();

interface Release {
  tag_name: string;
  published_at: string;
  prerelease?: boolean;
  assets?: { name: string; digest: string }[];
}

// Feeds answering from tables: npm packuments' `time`, GitHub releases per repo, and image registries that know the
// `repo:tag`s listed (each behind an anonymous-token challenge, as Docker Hub and GHCR are).
function sources(
  npm: Record<string, Record<string, string>>,
  releases: Record<string, Release[]> = {},
  tags: string[] = [],
): Sources {
  const json = (body: unknown, headers: Record<string, string> = {}): Response =>
    Response.json(body, { status: 200, headers });
  return {
    npm: 'https://npm.test',
    github: 'https://gh.test',
    node: 'https://node.test',
    pypi: 'https://pypi.test',
    fetch: (url, init) => {
      if (url.startsWith('https://npm.test/')) {
        const name = decodeURIComponent(url.slice('https://npm.test/'.length));
        const time = npm[name];
        return Promise.resolve(time ? json({ time }) : new Response('not found', { status: 404 }));
      }
      const repo = /^https:\/\/gh\.test\/repos\/([^/]+\/[^/]+)\/releases/.exec(url)?.[1];
      if (repo) {
        const list = (releases[repo] ?? []).map((r) => ({ prerelease: false, draft: false, assets: [], ...r }));
        return Promise.resolve(json(list));
      }
      if (url.startsWith('https://auth.test/token')) return Promise.resolve(json({ token: 'anon' }));
      const manifest = /^https:\/\/[^/]+\/v2\/(.+)\/manifests\/(.+)$/.exec(url);
      if (manifest) {
        const auth = new Headers(init?.headers).get('authorization');
        if (auth !== 'Bearer anon') {
          const challenge = 'Bearer realm="https://auth.test/token",service="registry.test"';
          return Promise.resolve(new Response('', { status: 401, headers: { 'www-authenticate': challenge } }));
        }
        const ref = `${manifest[1]}:${manifest[2]}`;
        if (!tags.includes(ref)) return Promise.resolve(new Response('', { status: 404 }));
        const digest = `sha256:${Bun.hash(ref).toString(16).padStart(64, '0')}`;
        return Promise.resolve(new Response('', { status: 200, headers: { 'docker-content-digest': digest } }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    },
  };
}

describe('sources take only what is a week old', () => {
  test('npm: the newest stable past the grace, Drizzle on its rc line', async () => {
    const src = sources({
      zod: {
        created: daysAgo(900),
        '4.6.7': daysAgo(30),
        '4.7.0': daysAgo(9),
        '4.8.0': daysAgo(2),
        '5.0.0-beta.1': daysAgo(20),
      },
      'drizzle-orm': {
        '1.0.0-rc.1': daysAgo(40),
        '1.0.0-rc.2': daysAgo(10),
        '1.0.0-rc.3': daysAgo(1),
        '0.45.0': daysAgo(8),
      },
    });
    expect(await npmCandidate(src, 'zod', '4.6.7', NOW)).toBe('4.7.0');
    expect(await npmCandidate(src, 'zod', '4.7.0', NOW)).toBeUndefined();
    expect(await npmCandidate(src, 'drizzle-orm', '1.0.0-rc.1', NOW)).toBe('1.0.0-rc.2');
    expect(NOW - Date.parse(daysAgo(7))).toBe(GRACE_MS);
  });

  test('Bun: its GitHub releases', async () => {
    const src = sources(
      {},
      {
        'oven-sh/bun': [
          { tag_name: 'bun-v1.4.5', published_at: daysAgo(14) },
          { tag_name: 'bun-v1.4.6', published_at: daysAgo(8) },
          { tag_name: 'bun-v1.5.0', published_at: daysAgo(3) },
        ],
      },
    );
    expect(await bunCandidate(src, '1.4.5', NOW)).toBe('1.4.6');
  });
});

// The Files app's feed as it was on 2026-12-03: a stable a week out, betas beside it, a newer stable too fresh.
const FILEBROWSER: Release[] = [
  { tag_name: 'v2.3.0-stable', published_at: daysAgo(2) },
  { tag_name: 'v2.2.0-beta', published_at: daysAgo(9) },
  { tag_name: 'v2.1.0-stable', published_at: daysAgo(9) },
  { tag_name: 'v2.1.6-beta', published_at: daysAgo(13) },
  { tag_name: 'v2.0.2-stable', published_at: daysAgo(41) },
];

describe('images and build pins', () => {
  test('the Files app moves to the newest stable a week old, in the tag shape it runs, once its registry has it', async () => {
    const registry = ['gtstef/filebrowser:2.1.0-stable', 'gtstef/filebrowser:2.3.0-stable'];
    const src = sources({}, { 'gtsteffaniak/filebrowser': FILEBROWSER }, registry);
    const pin = 'gtstef/filebrowser:2.0.2-stable';
    expect(await imageCandidate(src, 'filebrowser', pin, NOW)).toBe('gtstef/filebrowser:2.1.0-stable');
    expect(await imageCandidate(src, 'filebrowser', pin, NOW + 6 * 86_400_000)).toBe('gtstef/filebrowser:2.3.0-stable');
    expect(await imageCandidate(src, 'filebrowser', 'gtstef/filebrowser:2.1.0-stable', NOW)).toBeUndefined();
    // released but not pushed yet: nothing to move to
    const unpublished = sources({}, { 'gtsteffaniak/filebrowser': FILEBROWSER }, []);
    expect(await imageCandidate(unpublished, 'filebrowser', pin, NOW)).toBeUndefined();
  });

  test('an image pinned by digest gets the new tag’s digest; Valkey’s plain releases map to its alpine tags', async () => {
    const src = sources(
      {},
      {
        'aldinokemal/go-whatsapp-web-multidevice': [
          { tag_name: 'v9.12.0', published_at: daysAgo(8) },
          { tag_name: 'v9.13.0-rc.1', published_at: daysAgo(8), prerelease: true },
        ],
        'valkey-io/valkey': [
          { tag_name: '9.2.1', published_at: daysAgo(12) },
          { tag_name: '9.3.0', published_at: daysAgo(1) },
        ],
      },
      ['aldinokemal/go-whatsapp-web-multidevice:v9.12.0', 'library/valkey:9.2.1-alpine'],
    );
    const gowa = 'ghcr.io/aldinokemal/go-whatsapp-web-multidevice:v9.11.0@sha256:' + 'b'.repeat(64);
    expect(await imageCandidate(src, 'gowa', gowa, NOW)).toMatch(
      /^ghcr\.io\/aldinokemal\/go-whatsapp-web-multidevice:v9\.12\.0@sha256:[0-9a-f]{64}$/,
    );
    expect(await imageCandidate(src, 'valkey', 'valkey:9.2.0-alpine', NOW)).toBe('valkey:9.2.1-alpine');
  });

  test('Node moves only to a stable release, in its Debian variant, never to an alpha', async () => {
    const index = [
      { version: 'v27.0.0-alpha.0.2.0', date: daysAgo(9).slice(0, 10) },
      { version: 'v26.14.0-rc.1', date: daysAgo(12).slice(0, 10) },
      { version: 'v26.13.2', date: daysAgo(10).slice(0, 10) },
      { version: 'v26.13.1', date: daysAgo(40).slice(0, 10) },
    ];
    const base = sources({}, {}, [
      'library/node:27.0.0-alpha.0.2.0-bookworm',
      'library/node:26.14.0-rc.1-bookworm',
      'library/node:26.13.2-bookworm',
    ]);
    const src: Sources = {
      ...base,
      fetch: (url, init) =>
        url === 'https://node.test/index.json' ? Promise.resolve(Response.json(index)) : base.fetch(url, init),
    };
    expect(await buildCandidate(src, 'node', 'node:26.13.1-bookworm', NOW)).toBe('node:26.13.2-bookworm');
  });

  test('pctx comes with its archive checksum, from the release', async () => {
    const src = sources(
      {},
      {
        'portofcontext/pctx': [
          {
            tag_name: 'v1.1.0',
            published_at: daysAgo(10),
            assets: [{ name: 'pctx-x86_64-unknown-linux-gnu.tar.gz', digest: `sha256:${'c'.repeat(64)}` }],
          },
          { tag_name: 'pctx_executor-v0.5.0', published_at: daysAgo(10) },
        ],
      },
    );
    expect(await buildCandidate(src, 'pctx', `1.0.0@sha256:${'a'.repeat(64)}`, NOW)).toBe(
      `1.1.0@sha256:${'c'.repeat(64)}`,
    );
  });

  test('codebase-memory-mcp moves on by itself: its newest release past the grace, with its static build’s checksum', async () => {
    const asset = (sum: string) => [
      { name: 'codebase-memory-mcp-linux-amd64.tar.gz', digest: `sha256:${'f'.repeat(64)}` },
      { name: 'codebase-memory-mcp-linux-amd64-portable.tar.gz', digest: `sha256:${sum.repeat(64)}` },
    ];
    const src = sources(
      {},
      {
        'DeusData/codebase-memory-mcp': [
          { tag_name: 'v0.14.0', published_at: daysAgo(3), assets: asset('e') },
          { tag_name: 'v0.13.1-rc1', published_at: daysAgo(8), prerelease: true, assets: asset('c') },
          { tag_name: 'v0.13.0', published_at: daysAgo(9), assets: asset('d') },
          { tag_name: 'v0.12.1', published_at: daysAgo(50), assets: asset('a') },
        ],
      },
    );
    const pinned = `0.12.1@sha256:${'a'.repeat(64)}`;
    expect(await buildCandidate(src, 'codebase-memory-mcp', pinned, NOW)).toBe(`0.13.0@sha256:${'d'.repeat(64)}`);
    expect(await buildCandidate(src, 'codebase-memory-mcp', `0.13.0@sha256:${'d'.repeat(64)}`, NOW)).toBeUndefined();
  });

  test('every build pin in versions.json has a source that moves it on', async () => {
    const pinned = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', 'versions.json'), 'utf8')) as {
      builds: Record<string, string>;
    };
    const asked: string[] = [];
    const src: Sources = {
      ...sources({}),
      fetch: (url) => {
        asked.push(url);
        return Promise.resolve(Response.json([]));
      },
    };
    for (const [name, current] of Object.entries(pinned.builds)) {
      asked.length = 0;
      await buildCandidate(src, name, current, NOW).catch(() => undefined);
      expect({ name, asked: asked.length > 0 }).toEqual({ name, asked: true });
    }
  });
});

// A release folder, named for its commit: the workspace's manifests, its lock, Bun's version and the third-party pins.
function release(commit = COMMIT): string {
  const root = join(mkdtempSync(join(tmpdir(), 'release-')), `${commit}-5a8753938ad2`);
  const write = (rel: string, text: string): void => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  write('package.json', JSON.stringify({ name: 'agentlab', devDependencies: { oxlint: '1.95.0' } }));
  write(
    'packages/queue/package.json',
    JSON.stringify({ dependencies: { bullmq: '6.7.10', '@agentlab/log': 'workspace:*' } }),
  );
  write(
    'versions.json',
    `${JSON.stringify(
      { images: { filebrowser: 'gtstef/filebrowser:2.0.2-stable', valkey: 'valkey/valkey:9.2.0-alpine' }, builds: {} },
      null,
      2,
    )}\n`,
  );
  write('apps/host/package.json', JSON.stringify({ dependencies: { bullmq: '6.7.9', zod: '4.6.7' } }));
  write('apps/host/test/queue.test.ts', '');
  write('scripts/boundaries.test.ts', '');
  write('bun.lock', '{}\n');
  write('.bun-version', '1.4.5\n');
  return root;
}

test('the typecheck runs capped in the agents’ pool, unable to reach the network, stopped when it runs long', () => {
  const argv = sandboxed('/data/state/deps/scratch', '/data/state/deps/bun/1.4.6/bun-linux-x64/bun', '.', [
    'run',
    'typecheck',
  ]);
  const props = argv.flatMap((a, i) => (argv[i - 1] === '-p' ? [a] : []));
  for (const p of [
    'Slice=agentlab.slice',
    'MemoryMax=3G',
    'MemorySwapMax=0',
    'RuntimeMaxSec=900',
    'CPUWeight=20',
    'DynamicUser=yes',
    'PrivateNetwork=yes',
    'BindPaths=/data/state/deps/scratch:/run/deps-check',
    'BindReadOnlyPaths=/data/state/deps/bun/1.4.6/bun-linux-x64:/run/deps-bun',
    'WorkingDirectory=/run/deps-check',
  ]) {
    expect(props).toContain(p);
  }
  expect(argv).toContain('PATH=/run/deps-bun:/usr/local/bin:/usr/bin:/bin');
  expect(argv.slice(-4)).toEqual(['/usr/bin/env', '/run/deps-bun/bun', 'run', 'typecheck']);
  expect(argv).not.toContain('--quiet'); // systemd says how a unit that printed nothing ended
  // the install needs the network: a scope of its own, capped the same way
  expect(capped(['bun', 'install'])).toEqual([
    'systemd-run',
    '--quiet',
    '--scope',
    '--collect',
    '--slice=agentlab.slice',
    ...['MemoryHigh=2560M', 'MemoryMax=3G', 'MemorySwapMax=0', 'CPUWeight=20', 'RuntimeMaxSec=1800'].flatMap((p) => [
      '-p',
      p,
    ]),
    'bun',
    'install',
  ]);
});

test('pinned versions across the workspace, the highest where two differ; links are not ours to move', () => {
  const root = release();
  expect(Object.fromEntries(pinned(root))).toEqual({ oxlint: '1.95.0', bullmq: '6.7.10', zod: '4.6.7' });
  expect(versionsOf(root).images['valkey']).toBe('valkey/valkey:9.2.0-alpine');
});

const MAIN = 'a'.repeat(40);
const OVERLAY_TS = join(import.meta.dir, '..', '..', 'agentctl', 'src', 'overlay.ts');

// A run's base as the fake GitHub checks main out: the fixture copied into the run's base folder.
function withBase(env: DepsEnv, root = release()): DepsEnv {
  cpSync(root, baseTree(env), { recursive: true });
  return env;
}

test('the scratch copy gets the set applied to every manifest and pin', () => {
  const env = withBase({
    release: release(),
    dir: mkdtempSync(join(tmpdir(), 'deps-')),
    sources: sources({}),
    bun: 'bun',
    ci: 'no CI',
  });
  const scratch = prepare(env, [
    { kind: 'npm', name: 'bullmq', from: '6.7.10', to: '6.8.0' },
    { kind: 'image', name: 'valkey', from: 'a', to: 'valkey/valkey:9.2.1-alpine' },
    { kind: 'build', name: 'git', from: '2.50.1', to: '2.52.0' },
  ]);
  const host = JSON.parse(readFileSync(join(scratch, 'apps/host/package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  expect(host.dependencies).toEqual({ bullmq: '6.8.0', zod: '4.6.7' });
  expect(versionsOf(scratch)).toEqual({
    images: { filebrowser: 'gtstef/filebrowser:2.0.2-stable', valkey: 'valkey/valkey:9.2.1-alpine' },
    builds: { git: '2.52.0' },
  });
  // one pin per line, as the shell scripts read them (image/build-args)
  expect(readFileSync(join(scratch, 'versions.json'), 'utf8')).toContain(
    '\n    "valkey": "valkey/valkey:9.2.1-alpine"\n',
  );
  // the base itself is never written to
  expect(versionsOf(baseTree(env)).images['valkey']).toBe('valkey/valkey:9.2.0-alpine');
});

test('a second accepted run keeps what the first one took: the overlay is all the passing files differ from main by', () => {
  // the second run's base: main's own files kept in BASE by overlay.ts, the first run's upgrades on top
  const env: DepsEnv = withBase({
    release: release(),
    dir: mkdtempSync(join(tmpdir(), 'deps-')),
    sources: sources({}),
    bun: 'bun',
    ci: '',
  });
  const kept = join(baseTree(env), '.deps-base');
  copyDepFiles(baseTree(env), kept);
  writeFileSync(join(kept, 'bun.lock'), '{"commit": true}\n');
  writeFileSync(join(kept, '.bun-version'), '1.4.4\n');
  const first = prepare(env, [
    { kind: 'image', name: 'filebrowser', from: 'a', to: 'gtstef/filebrowser:2.1.0-stable' },
    { kind: 'npm', name: 'bullmq', from: '6.7.10', to: '6.8.0' },
  ]);
  for (const rel of ['packages/queue/package.json', 'apps/host/package.json', 'versions.json']) {
    writeFileSync(join(baseTree(env), rel), readFileSync(join(first, rel)));
  }
  // the second run moves only zod
  const passing = join(env.dir, 'passing');
  copyDepFiles(prepare(env, [{ kind: 'npm', name: 'zod', from: '4.6.7', to: '4.7.0' }]), passing);
  accept(env, passing);
  expect(JSON.parse(readFileSync(join(env.dir, 'overlay', 'overlay.json'), 'utf8'))).toMatchObject({
    baseLock: createHash('sha256').update('{"commit": true}\n').digest('hex'),
    npm: { bullmq: '6.8.0', zod: '4.7.0' },
    bun: '1.4.5',
    images: { filebrowser: 'gtstef/filebrowser:2.1.0-stable' },
    builds: {},
  });
  // a base with no overlay applied is main's own files
  const plain = withBase({ ...env, dir: mkdtempSync(join(tmpdir(), 'deps-')) });
  copyDepFiles(
    prepare(plain, [{ kind: 'image', name: 'valkey', from: 'a', to: 'valkey/valkey:9.2.1-alpine' }]),
    passing,
  );
  accept(plain, passing);
  expect(JSON.parse(readFileSync(join(plain.dir, 'overlay', 'overlay.json'), 'utf8'))).toMatchObject({
    baseLock: createHash('sha256').update('{}\n').digest('hex'),
    npm: {},
    bun: null,
    images: { valkey: 'valkey/valkey:9.2.1-alpine' },
  });
});

test("an upgrade that lands on main's version still reaches an install whose own pin was older", () => {
  // the install pins valkey 9.1.0 (state/deps/pins.json, applied to the base); main is at 9.2.0
  const env: DepsEnv = withBase({
    release: release(),
    dir: mkdtempSync(join(tmpdir(), 'deps-')),
    sources: sources({}),
    bun: 'bun',
    ci: '',
  });
  const kept = join(baseTree(env), '.deps-base');
  copyDepFiles(baseTree(env), kept);
  const pins = versionsOf(baseTree(env));
  writeFileSync(
    join(baseTree(env), 'versions.json'),
    `${JSON.stringify({ ...pins, images: { ...pins.images, valkey: 'valkey/valkey:9.1.0-alpine' } }, null, 2)}\n`,
  );
  const passing = join(env.dir, 'passing');
  copyDepFiles(prepare(env, [{ kind: 'image', name: 'valkey', from: 'a', to: 'valkey/valkey:9.2.0-alpine' }]), passing);
  accept(env, passing);
  const got = JSON.parse(readFileSync(join(env.dir, 'overlay', 'overlay.json'), 'utf8')) as { images: object };
  expect(got.images).toEqual({ valkey: 'valkey/valkey:9.2.0-alpine' });
});

// A fake GitHub. main is `head`, checked out as the fixture; each commit records the pins in its files and each push
// starts a CI run that stays pending for `pending` looks. Its jobs: tests red while the set pins any of
// `bad`; a `mainRed` job red everywhere (on the base too); a `flaky` job red the first time it runs only. A commit
// whose message names jobs (CI-Job lines) runs only those.
interface Commit {
  sha: string;
  parent: string;
  message: string;
  pins: string[];
}

interface FakeCi extends Ci {
  head: string;
  commits: Commit[];
  pushes: { branch: string; sha: string }[];
  removed: string[];
}

interface Behavior {
  bad?: Record<string, string>;
  flaky?: string[];
  mainRed?: string[];
  pending?: number;
  refuse?: string;
}

const JOBS = ['types', 'tests', 'lint (workspace)', 'browser'];

function fakeCi(b: Behavior = {}, tree = release()): FakeCi {
  const left = new Map<string, number>();
  const decided = new Map<string, Awaited<ReturnType<Ci['status']>>>();
  const ran = new Set<string>();
  const ci: FakeCi = {
    head: MAIN,
    commits: [],
    pushes: [],
    removed: [],
    main: async () => {
      await Promise.resolve();
      return ci.head;
    },
    checkout: async (_sha, dir) => {
      await Promise.resolve();
      cpSync(tree, dir, { recursive: true });
    },
    commit: async (files, parent, message) => {
      await Promise.resolve();
      const v = versionsOf(files);
      const pins = { ...Object.fromEntries(pinned(files)), ...v.images, ...v.builds };
      const sha = `c${ci.commits.length + 1}`;
      ci.commits.push({ sha, parent, message, pins: Object.entries(pins).map(([n, x]) => `${n}@${x}`) });
      return sha;
    },
    push: async (sha, branch) => {
      await Promise.resolve();
      if (b.refuse) return { ok: false, reason: b.refuse };
      ci.pushes.push({ branch, sha });
      left.set(sha, b.pending ?? 0);
      return { ok: true };
    },
    status: async (sha) => {
      await Promise.resolve();
      const known = decided.get(sha);
      if (known) return known;
      const looks = left.get(sha);
      const commit = ci.commits.find((c) => c.sha === sha);
      if (looks === undefined || !commit) throw new Error(`no run on ${sha}`);
      const url = `https://ci.test/runs/${sha}`;
      if (looks > 0) {
        left.set(sha, looks - 1);
        return { state: 'pending', url };
      }
      const only = [...commit.message.matchAll(/^CI-Job: (.+)$/gm)].map((m) => m[1] ?? '');
      const broken = Object.entries(b.bad ?? {}).find(([n, v]) => commit.pins.includes(`${n}@${v}`))?.[0];
      const jobs: JobResult[] = JOBS.map((name) => {
        if (only.length && !only.includes(name)) return { name, ok: null, url: `${url}/job/${name}` };
        let ok = !(b.mainRed ?? []).includes(name) && !(name === 'tests' && broken);
        if ((b.flaky ?? []).includes(name) && !ran.has(name)) ok = false;
        ran.add(name);
        return { name, ok, url: `${url}/job/${name}` };
      });
      const red = jobs.filter((j) => j.ok === false);
      const lines = red.map((j) =>
        j.name === 'tests' && broken ? `(fail) ${broken} broke the queue tests` : `(fail) ${j.name} timed out`,
      );
      const got: Awaited<ReturnType<Ci['status']>> = red.length
        ? {
            state: 'failed',
            url,
            jobs,
            log: [`CI run: ${url}`, `failed job: ${red.map((j) => j.name).join(', ')}`, ...lines].join('\n'),
          }
        : { state: 'passed', url, jobs };
      decided.set(sha, got);
      return got;
    },
    remove: async (branch) => {
      await Promise.resolve();
      ci.removed.push(branch);
    },
  };
  return ci;
}

const TRACKED = /bullmq@6.8|zod@4.7|filebrowser@.*2.1/;
const tracked = (ci: FakeCi, sha: string): string[] =>
  (ci.commits.find((c) => c.sha === sha)?.pins ?? []).filter((x) => TRACKED.test(x));

// The job's calls: each wait passes on a fake clock, as the delayed job comes back.
async function untilDone(host: Host, env: DepsEnv, max = 40, start = NOW): Promise<{ report: Report; calls: number }> {
  let at = start;
  const timed: DepsEnv = { ...env, now: () => at };
  for (let calls = 1; calls <= max; calls += 1) {
    const got = await depsUpgrade(host, timed);
    if ('joined' in got) throw new Error(`joined ${got.joined}`);
    if ('report' in got) return { report: got.report, calls };
    at = got.wait.until;
  }
  throw new Error('the run never ended');
}

const heldIn = (env: DepsEnv): Record<string, Held> =>
  JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;
const statusIn = (env: DepsEnv): Record<string, unknown> =>
  JSON.parse(readFileSync(join(env.dir, 'status.json'), 'utf8')) as Record<string, unknown>;

describe('the upgrade, decided by CI', () => {
  const registry = () =>
    sources(
      {
        bullmq: { '6.7.10': daysAgo(40), '6.8.0': daysAgo(10) },
        zod: { '4.6.7': daysAgo(40), '4.7.0': daysAgo(10) },
        oxlint: { '1.95.0': daysAgo(40) },
      },
      {
        'oven-sh/bun': [{ tag_name: 'bun-v1.4.5', published_at: daysAgo(30) }],
        'gtsteffaniak/filebrowser': FILEBROWSER,
      },
      ['gtstef/filebrowser:2.1.0-stable'],
    );
  const envOf = (fake: Fake, ci: DepsEnv['ci'], src = registry()): DepsEnv => ({
    release: release(),
    dir: join(fake.host.paths.state, 'deps'),
    sources: src,
    bun: 'bun',
    ci,
  });

  test('all passing together: checked here, one CI run on a branch of main, then the overlay', async () => {
    const fake = fakeHost();
    const ci = fakeCi({ pending: 1 });
    const env = envOf(fake, ci);
    const { report, calls } = await untilDone(fake.host, env);
    expect(calls).toBe(2); // CI was still running at the first look: the job waited once
    expect(report.upgraded.map((c) => `${c.name}@${c.to}`)).toEqual([
      'bullmq@6.8.0',
      'zod@4.7.0',
      'filebrowser@gtstef/filebrowser:2.1.0-stable',
    ]);
    expect([report.held, report.flakes, report.deferred]).toEqual([[], [], []]);
    expect(ci.pushes).toHaveLength(1);
    // no overlay yet: the base is main itself
    expect(ci.commits.map((c) => c.parent)).toEqual([MAIN]);
    expect(ci.pushes[0]?.branch).toMatch(/^deps\/2026-12-03-[0-9a-f]{8}$/);
    expect(ci.commits[0]?.message).toBe(
      'build(deps): bullmq 6.8.0, zod 4.7.0, filebrowser gtstef/filebrowser:2.1.0-stable',
    );
    expect(ci.removed).toEqual(ci.pushes.map((p) => p.branch));
    // only the quick check ran here, capped: an install and a typecheck, never a suite
    const ran = fake.calls.map((c) => c.cmd.join(' '));
    expect(ran.some((c) => c.startsWith('systemd-run --quiet --scope') && c.endsWith('bun install'))).toBe(true);
    expect(ran.some((c) => c.startsWith('systemd-run --wait') && c.endsWith('run typecheck'))).toBe(true);
    expect(ran.filter((c) => /check\.sh|bun test|vitest|verify/.test(c))).toEqual([]);
    const overlay = join(env.dir, 'overlay');
    expect(JSON.parse(readFileSync(join(overlay, 'overlay.json'), 'utf8'))).toMatchObject({
      baseLock: createHash('sha256').update('{}\n').digest('hex'),
      npm: { bullmq: '6.8.0', zod: '4.7.0' },
      bun: null,
      images: { filebrowser: 'gtstef/filebrowser:2.1.0-stable' },
      builds: {},
    });
    expect(readFileSync(join(overlay, 'apps/host/package.json'), 'utf8')).toContain('"zod": "4.7.0"');
    for (const left of ['base', 'scratch', 'tried', 'passing', 'run.json', 'lease.json', 'run.lock']) {
      expect(existsSync(join(env.dir, left))).toBe(false);
    }
    expect(statusIn(env)).toMatchObject({ state: 'done', main: MAIN, flakes: [], held: [] });
    expect(fake.host.store.events(['deps'])).toHaveLength(1);
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ title: '3 dependencies upgraded', ok: true });
  });

  test('a red job is attributed first: red on the upgrade twice and green without it holds back only that upgrade', async () => {
    const fake = fakeHost();
    const ci = fakeCi({ bad: { bullmq: '6.8.0' } });
    const env = envOf(fake, ci);
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod', 'filebrowser']);
    expect(report.held.map((c) => [c.name, c.to, c.check])).toEqual([['bullmq', '6.8.0', 'ci']]);
    expect(report.flakes).toEqual([]);
    // together; its red job again with the set and on the base alone; then each alone on what passed, bullmq
    // attributed the same way; every branch on main and deleted after
    const all = ['bullmq@6.8.0', 'zod@4.7.0', 'filebrowser@gtstef/filebrowser:2.1.0-stable'];
    expect(ci.pushes.map((p) => [p.branch.replace(/^deps\/2026-12-03-[0-9a-f]{8}/, '*'), tracked(ci, p.sha)])).toEqual([
      ['*', all],
      ['*-rerun', all],
      ['*-control', []],
      ['*', ['bullmq@6.8.0']],
      ['*-rerun', ['bullmq@6.8.0']],
      ['*-control', []],
      ['*', ['zod@4.7.0']],
      ['*', ['zod@4.7.0', 'filebrowser@gtstef/filebrowser:2.1.0-stable']],
    ]);
    expect(ci.commits[1]?.message).toEndWith('\n\nCI-Job: tests');
    expect(ci.commits[2]?.message).toEndWith('\n\nCI-Job: tests');
    // candidates and reruns on main; each control on its rerun, so its diff is the upgrade undone
    for (const [i, c] of ci.commits.entries()) {
      const control = c.message.startsWith('build(deps): the base without');
      expect(c.parent).toBe(control ? (ci.commits[i - 1]?.sha ?? '') : MAIN);
    }
    expect(ci.removed.toSorted()).toEqual(ci.pushes.map((p) => p.branch).toSorted());
    const held = heldIn(env);
    expect(held['npm:bullmq']).toMatchObject({
      version: '6.8.0',
      check: 'ci',
      main: MAIN,
      url: 'https://ci.test/runs/c5',
    });
    expect(held['npm:bullmq']?.log).toContain('tests failed with the upgrade twice and passed without it.');
    expect(held['npm:bullmq']?.log).toContain('(fail) bullmq broke the queue tests');
    expect(statusIn(env)['held']).toEqual([
      {
        kind: 'npm',
        name: 'bullmq',
        from: '6.7.10',
        to: '6.8.0',
        check: 'ci',
        why: 'CI failed: bullmq broke the queue tests',
        url: 'https://ci.test/runs/c5',
      },
    ]);
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ title: '2 upgraded, 1 held back', ok: true });
    // the next run on the same main doesn't try it again; once main moves on (a fix may be in it), it does
    withBase(env);
    const names = async (main: string) => (await candidates(fake.host, env, held, main)).map((c) => c.name);
    expect(await names(MAIN)).not.toContain('bullmq');
    expect(await names('b'.repeat(40))).toContain('bullmq');
  });

  test('red on the base too is main’s failure, not the upgrade’s: all taken, the job recorded once as a bug to fix', async () => {
    const fake = fakeHost();
    const ci = fakeCi({ mainRed: ['browser'] });
    const env = envOf(fake, ci);
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded).toHaveLength(3);
    expect(report.held).toEqual([]);
    expect(report.flakes.map((f) => [f.job, f.kind, f.url])).toEqual([
      ['browser', 'main', 'https://ci.test/runs/c3/job/browser'],
    ]);
    expect(ci.pushes.map((p) => p.branch.replace(/^deps\/2026-12-03-[0-9a-f]{8}/, '*'))).toEqual([
      '*',
      '*-rerun',
      '*-control',
    ]);
    expect(heldIn(env)).toEqual({});
    expect(statusIn(env)['flakes']).toEqual([
      { job: 'browser', url: 'https://ci.test/runs/c3/job/browser', kind: 'main' },
    ]);
    // the hub's one card for the run reads it through the host API
    expect(depsRun(env.dir)).toMatchObject({
      state: 'done',
      upgraded: [{ name: 'bullmq' }, { name: 'zod' }, { name: 'filebrowser' }],
      flakes: [{ job: 'browser', kind: 'main' }],
    });
    const events = fake.host.store.events(['deps']);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ title: '3 dependencies upgraded, 1 flaky check to fix', ok: true });
    expect(events[0]?.detail).toContain('browser fails on main too: https://ci.test/runs/c3/job/browser');
  });

  test('green when run again is a flake: the upgrade is taken and the flake recorded with its job', async () => {
    const fake = fakeHost();
    const ci = fakeCi({ flaky: ['browser'] });
    const env = envOf(fake, ci);
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded).toHaveLength(3);
    expect(report.flakes.map((f) => [f.job, f.kind, f.url])).toEqual([
      ['browser', 'flaky', 'https://ci.test/runs/c1/job/browser'],
    ]);
    expect(existsSync(join(env.dir, 'overlay', 'overlay.json'))).toBe(true);
  });

  test('a job already red on the base this run is the base’s at once, never rerun again', async () => {
    const fake = fakeHost();
    const ci = fakeCi({ bad: { bullmq: '6.8.0' }, mainRed: ['browser'] });
    const env = envOf(fake, ci);
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod', 'filebrowser']);
    expect(report.held.map((c) => c.name)).toEqual(['bullmq']);
    expect(report.flakes.map((f) => f.job)).toEqual(['browser']);
    // zod alone and zod with filebrowser are red only on browser, already the base's: no reruns for them
    expect(ci.pushes.slice(6).map((p) => p.branch.endsWith('-rerun') || p.branch.endsWith('-control'))).toEqual([
      false,
      false,
    ]);
  });

  test('a restart or a deploy while CI runs carries on waiting for that run: it never pushes again', async () => {
    const fake = fakeHost();
    const ci = fakeCi({ pending: 3 });
    const env: DepsEnv = { ...envOf(fake, ci), job: 'j1' };
    const first = await depsUpgrade(fake.host, { ...env, now: () => NOW });
    expect(first).toEqual({ wait: { until: NOW + CI_POLL_MS, why: `CI on ${ci.pushes[0]?.branch ?? ''}` } });
    const saved = JSON.parse(readFileSync(join(env.dir, 'run.json'), 'utf8')) as SavedRun;
    expect(saved.state).toBe('awaiting_ci');
    expect(saved.context.sha).toBe('c1');
    // a new process on a new release (agentlab was deployed meanwhile), the same state folder: the same run
    const again = await depsUpgrade(fake.host, { ...env, release: release(), now: () => NOW + 60_000 });
    expect('wait' in again).toBe(true);
    expect(ci.removed).toEqual([]);
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded).toHaveLength(3);
    expect(ci.pushes).toHaveLength(1);
  });

  test('a second trigger while a run waits on CI joins it; an owner whose lease ran out is taken over', async () => {
    const fake = fakeHost();
    const ci = fakeCi({ pending: 3 });
    const env: DepsEnv = { ...envOf(fake, ci), job: 'scheduled-1' };
    const first = await depsUpgrade(fake.host, { ...env, now: () => NOW });
    if (!('wait' in first)) throw new Error('expected a wait');
    // the update after a deploy, the hub's run-now: the run in flight, nothing new
    expect(await depsUpgrade(fake.host, { ...env, job: 'after-deploy', now: () => NOW + 1000 })).toEqual({
      joined: 'scheduled-1',
    });
    expect(ci.pushes).toHaveLength(1);
    // the owner never came back: once its lease ran out, the next job carries the same run on
    const later = first.wait.until + LEASE_GRACE_MS + 1;
    const took = await depsUpgrade(fake.host, { ...env, job: 'next-day', now: () => later });
    expect('joined' in took).toBe(false);
    const { report } = await untilDone(fake.host, { ...env, job: 'next-day' }, 40, later);
    expect(report.upgraded).toHaveLength(3);
    expect(ci.pushes).toHaveLength(1);
  });

  test('one process moves the run at a time: a live one holding the lock is joined, a dead one’s lock is taken', async () => {
    const fake = fakeHost();
    const ci = fakeCi();
    const env = envOf(fake, ci);
    mkdirSync(env.dir, { recursive: true });
    writeFileSync(join(env.dir, 'run.lock'), String(process.ppid));
    expect(await depsUpgrade(fake.host, env)).toEqual({ joined: 'another process moving the run now' });
    expect(ci.pushes).toEqual([]);
    writeFileSync(join(env.dir, 'run.lock'), '2147483646');
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded).toHaveLength(3);
  });

  test('a check that fails here never reaches CI: held with that check and the code it points at', async () => {
    const fake = fakeHost();
    fake.answer = (cmd, opts) => {
      const zod = pinned(String(opts.cwd ?? '')).get('zod');
      return cmd.at(-1) === 'typecheck' && zod === '4.7.0'
        ? { code: 2, out: "apps/host/src/x.ts(3,7): error TS2322: zod's types moved" }
        : { code: 0, out: '' };
    };
    const ci = fakeCi();
    const env = envOf(fake, ci);
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['bullmq', 'filebrowser']);
    expect(report.held.map((c) => [c.name, c.check])).toEqual([['zod', 'typecheck']]);
    expect(ci.pushes).toHaveLength(2); // bullmq alone, then filebrowser on top: zod never left the host
    expect(heldIn(env)['npm:zod']?.log).toStartWith(
      "1 code change needed:\napps/host/src/x.ts:3 zod's types moved (TS2322)\n\n",
    );
  });

  test('no sign-in to push with: the run fails saying so, holds nothing and leaves no run behind', async () => {
    const fake = fakeHost();
    const env = envOf(fake, 'no home to push from: set [updates] deps_git_home');
    expect((await rejection(untilDone(fake.host, env))).message).toBe(
      'could not start from main: no home to push from: set [updates] deps_git_home',
    );
    expect(statusIn(env)).toMatchObject({ state: 'failed', upgraded: [], held: [] });
    expect(heldIn(env)).toEqual({});
    expect(existsSync(join(env.dir, 'run.json'))).toBe(false);
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ title: 'Dependency run failed', ok: false });
  });

  test('a push that keeps failing is tried again later, a capped number of times', async () => {
    const fake = fakeHost();
    const env = envOf(fake, fakeCi({ refuse: 'remote: Permission denied' }));
    let at = NOW;
    const timed: DepsEnv = { ...env, now: () => at };
    const waits: number[] = [];
    let error = '';
    for (let i = 0; i < 10; i += 1) {
      try {
        const got = await depsUpgrade(fake.host, timed);
        if (!('wait' in got)) break;
        waits.push(got.wait.until - at);
        at = got.wait.until;
      } catch (e) {
        error = (e as Error).message;
        break;
      }
    }
    expect(waits).toEqual([PUSH_RETRY_MS, PUSH_RETRY_MS]);
    expect(error).toBe('could not push the branch for CI: remote: Permission denied');
  });

  test('CI that never finishes leaves the set for the next run: its branch deleted, nothing held or taken', async () => {
    const fake = fakeHost();
    const ci = fakeCi({ pending: 1000 });
    const env = envOf(fake, ci);
    const { report } = await untilDone(fake.host, env, 200);
    expect([report.upgraded, report.held]).toEqual([[], []]);
    expect(report.deferred.map((c) => c.name)).toEqual(['bullmq', 'zod', 'filebrowser']);
    expect(ci.removed).toEqual(ci.pushes.map((p) => p.branch));
    expect(heldIn(env)).toEqual({});
    expect(existsSync(join(env.dir, 'overlay'))).toBe(false);
    const event = fake.host.store.events(['deps'])[0];
    expect(event).toMatchObject({ title: '3 left for the next run', ok: true });
    expect(event?.detail).toMatch(/did not finish within 2 h: https:\/\/ci\.test\/runs\/c1\)$/);
  });

  test("a newer Bun it can't verify is held, with why, and never pushed", async () => {
    const fake = fakeHost();
    const ci = fakeCi();
    const src = sources({}, { 'oven-sh/bun': [{ tag_name: 'bun-v1.4.6', published_at: daysAgo(9) }] });
    const env = envOf(fake, ci, src);
    const { report } = await untilDone(fake.host, env);
    expect(report.held).toEqual([{ kind: 'bun', name: 'bun', from: '1.4.5', to: '1.4.6', check: 'download' }]);
    expect(heldIn(env)['bun:bun']?.log).toContain('no Bun release key');
    expect(ci.pushes).toEqual([]);
  });

  test('only pins moved: nothing to install or typecheck here, CI decides', async () => {
    const fake = fakeHost();
    const ci = fakeCi();
    const src = sources(
      { bullmq: { '6.7.10': daysAgo(40) }, zod: {}, oxlint: {} },
      { 'gtsteffaniak/filebrowser': FILEBROWSER },
      ['gtstef/filebrowser:2.1.0-stable'],
    );
    const env = envOf(fake, ci, src);
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['filebrowser']);
    expect(fake.calls).toEqual([]);
    expect(ci.pushes).toHaveLength(1);
    expect(readFileSync(join(env.dir, 'overlay', 'bun.lock'), 'utf8')).toBe('{}\n');
  });

  test('the accepted overlay is the next run’s base: one commit on main, every branch on it, nothing lost', async () => {
    const fake = fakeHost();
    fake.answer = (cmd) => {
      if (!cmd[1]?.endsWith('overlay.ts')) return { code: 0, out: '' };
      const ran = Bun.spawnSync(['bun', OVERLAY_TS, ...cmd.slice(2)]);
      return { code: ran.exitCode, out: `${ran.stdout.toString()}${ran.stderr.toString()}` };
    };
    const tree = release();
    const ci = fakeCi({}, tree);
    const pinsOnly = sources(
      { bullmq: { '6.7.10': daysAgo(40) }, zod: {}, oxlint: {} },
      { 'gtsteffaniak/filebrowser': FILEBROWSER },
      ['gtstef/filebrowser:2.1.0-stable'],
    );
    const env = envOf(fake, ci, pinsOnly);
    expect((await untilDone(fake.host, env)).report.upgraded.map((c) => c.name)).toEqual(['filebrowser']);
    // the next day zod is out too, main unchanged
    const next = { ...env, sources: sources({ bullmq: { '6.7.10': daysAgo(40) }, zod: { '4.7.0': daysAgo(10) } }) };
    const { report } = await untilDone(fake.host, next);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod']);
    const [, base, candidate] = ci.commits;
    expect([base?.parent, base?.message]).toEqual([MAIN, 'build(deps): the accepted upgrades, on main']);
    expect(base?.pins).toContain('filebrowser@gtstef/filebrowser:2.1.0-stable');
    expect(candidate?.parent).toBe(base?.sha);
    expect(JSON.parse(readFileSync(join(env.dir, 'overlay', 'overlay.json'), 'utf8'))).toMatchObject({
      npm: { zod: '4.7.0' },
      images: { filebrowser: 'gtstef/filebrowser:2.1.0-stable' },
    });
    expect(versionsOf(tree).images['filebrowser']).toBe('gtstef/filebrowser:2.0.2-stable'); // main never written
  });

  test('what only older checks held back is tried again; what these checks held on this main stays held', async () => {
    const fake = fakeHost();
    const ci = fakeCi();
    const env = envOf(fake, ci);
    mkdirSync(env.dir, { recursive: true });
    const stale = { check: 'verify', log: '', at: 1 };
    writeFileSync(
      join(env.dir, 'held.json'),
      JSON.stringify({
        'npm:zod': { ...stale, version: '4.7.0', checks: CHECKS - 1 },
        'image:filebrowser': { ...stale, version: 'gtstef/filebrowser:2.1.0-stable' },
        'npm:bullmq': { ...stale, version: '6.8.0', log: 'broke', checks: CHECKS, main: MAIN },
      }),
    );
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod', 'filebrowser']);
    expect(ci.commits[0]?.pins).toEqual([
      'oxlint@1.95.0',
      'bullmq@6.7.10',
      'zod@4.7.0',
      'filebrowser@gtstef/filebrowser:2.1.0-stable',
      'valkey@valkey/valkey:9.2.0-alpine',
    ]);
    expect(Object.keys(heldIn(env))).toEqual(['npm:bullmq']);
  });

  test('a hold on a version main or the release already has is gone from the card at once and from held.json', async () => {
    const fake = fakeHost();
    const ci = fakeCi();
    const env = envOf(fake, ci);
    mkdirSync(env.dir, { recursive: true });
    const by = { check: 'ci', log: 'red', at: 1, checks: CHECKS, main: MAIN };
    writeFileSync(
      join(env.dir, 'held.json'),
      JSON.stringify({ 'npm:oxlint': { ...by, version: '1.95.0' }, 'npm:zod': { ...by, version: '4.7.0' } }),
    );
    expect(heldUpdates(env.dir, env.release).map((h) => h.name)).toEqual(['npm:zod']);
    await untilDone(fake.host, env);
    expect(Object.keys(heldIn(env))).toEqual(['npm:zod']);
  });

  test('up to date says so, and pushes nothing', async () => {
    const fake = fakeHost();
    const ci = fakeCi();
    const env = envOf(fake, ci, sources({ bullmq: { '6.7.10': daysAgo(40) }, zod: {}, oxlint: {} }));
    expect(await depsUpgrade(fake.host, env)).toEqual({
      report: { upgraded: [], held: [], deferred: [], flakes: [] },
    });
    expect(fake.host.store.events(['deps'])[0]?.title).toBe('Dependencies up to date');
    expect(existsSync(join(env.dir, 'overlay'))).toBe(false);
    expect(ci.pushes).toEqual([]);
  });

  test('the title says what happened: taken, held, left for later and flakes to fix', () => {
    const c = { kind: 'npm' as const, name: 'zod', from: '4.6.0', to: '4.7.0' };
    const flake = { job: 'browser', url: 'u', kind: 'main' as const, log: '' };
    const none = { upgraded: [], held: [], deferred: [], flakes: [] };
    expect(depsTitle({ ...none, held: [{ ...c, check: 'ci' }] })).toBe('1 held back, none upgraded');
    expect(depsTitle({ ...none, upgraded: [c] })).toBe('1 dependency upgraded');
    expect(depsTitle({ ...none, upgraded: [c, c], held: [{ ...c, check: 'ci' }] })).toBe('2 upgraded, 1 held back');
    expect(depsTitle({ ...none, upgraded: [c], flakes: [flake] })).toBe('1 dependency upgraded, 1 flaky check to fix');
    expect(depsTitle({ ...none, deferred: [c] })).toBe('1 left for the next run');
  });
});
