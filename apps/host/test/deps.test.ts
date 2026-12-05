// The daily dependency upgrade (new in the TypeScript host): the 7-day grace per source, the overlay it accepts, and
// the run decided by CI (a fake GitHub here) with the bisect that holds back only what fails.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Host } from '../src/context.ts';
import type { Ci } from '../src/deps/ci.ts';
import { PUSH_RETRY_MS, type SavedRun } from '../src/deps/machine.ts';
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
  BASE,
  candidates,
  capped,
  CHECKS,
  copyDepFiles,
  CI_POLL_MS,
  depsTitle,
  depsUpgrade,
  pinned,
  prepare,
  releaseOf,
  sandboxed,
  versionsOf,
  type DepsEnv,
  type Held,
  type Report,
} from '../src/deps/upgrade.ts';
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
    new Response(JSON.stringify(body), { status: 200, headers });
  return {
    npm: 'https://npm.test',
    github: 'https://gh.test',
    node: 'https://node.test',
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
        url === 'https://node.test/index.json'
          ? Promise.resolve(new Response(JSON.stringify(index)))
          : base.fetch(url, init),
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

test('the scratch copy gets the set applied to every manifest and pin', () => {
  const root = release();
  const env: DepsEnv = {
    release: root,
    dir: mkdtempSync(join(tmpdir(), 'deps-')),
    sources: sources({}),
    bun: 'bun',
    ci: 'no CI',
  };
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
});

test('a second accepted run keeps what the first one took: the overlay is all the release differs from its commit by', () => {
  // the release the launcher built with the first overlay: the commit's files kept in BASE, the upgrades on top
  const root = release();
  const commit = join(root, BASE);
  for (const rel of ['package.json', 'packages/queue/package.json', 'apps/host/package.json', 'versions.json']) {
    mkdirSync(join(commit, rel, '..'), { recursive: true });
    writeFileSync(join(commit, rel), readFileSync(join(root, rel)));
  }
  writeFileSync(join(commit, 'bun.lock'), '{"commit": true}\n');
  writeFileSync(join(commit, '.bun-version'), '1.4.4\n');
  const first = prepare(
    { release: root, dir: mkdtempSync(join(tmpdir(), 'deps-')), sources: sources({}), bun: 'bun', ci: '' },
    [
      { kind: 'image', name: 'filebrowser', from: 'a', to: 'gtstef/filebrowser:2.1.0-stable' },
      { kind: 'npm', name: 'bullmq', from: '6.7.10', to: '6.8.0' },
    ],
  );
  for (const rel of ['packages/queue/package.json', 'apps/host/package.json', 'versions.json']) {
    writeFileSync(join(root, rel), readFileSync(join(first, rel)));
  }
  const env: DepsEnv = {
    release: root,
    dir: mkdtempSync(join(tmpdir(), 'deps-')),
    sources: sources({}),
    bun: 'bun',
    ci: '',
  };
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
  // a release built without an overlay is its commit's own files
  const plain = { ...env, release: release(), dir: mkdtempSync(join(tmpdir(), 'deps-')) };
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

test('a release reached through its `current` link is copied, never written to', () => {
  const root = release();
  const before = readFileSync(join(root, 'versions.json'), 'utf8');
  const link = join(mkdtempSync(join(tmpdir(), 'deps-rel-')), 'current');
  symlinkSync(root, link);
  const env: DepsEnv = {
    release: link,
    dir: mkdtempSync(join(tmpdir(), 'deps-')),
    sources: sources({}),
    bun: 'bun',
    ci: 'no CI',
  };
  const scratch = prepare(env, [{ kind: 'image', name: 'valkey', from: 'a', to: 'valkey/valkey:9.2.1-alpine' }]);
  expect(lstatSync(scratch).isSymbolicLink()).toBe(false);
  expect(versionsOf(scratch).images['valkey']).toBe('valkey/valkey:9.2.1-alpine');
  expect(readFileSync(join(root, 'versions.json'), 'utf8')).toBe(before);
});

// A fake GitHub: each push records the set it carries (the pins in the pushed files); CI on it stays pending for
// `pending` looks, then fails while the set pins any of `bad` (or always, when the base is `red`), else passes.
interface FakeCi extends Ci {
  pushes: { branch: string; base: string; message: string; pins: string[] }[];
  removed: string[];
}

function fakeCi(bad: Record<string, string> = {}, pending = 1, refuse?: string, red = false): FakeCi {
  const runs = new Map<string, { left: number; broken: string | undefined }>();
  const ci: FakeCi = {
    pushes: [],
    removed: [],
    push: async (files, base, branch, message) => {
      await Promise.resolve();
      if (refuse) return { ok: false, reason: refuse };
      const pins: Record<string, string> = { ...Object.fromEntries(pinned(files)), ...versionsOf(files).images };
      ci.pushes.push({ branch, base, message, pins: Object.entries(pins).map(([n, v]) => `${n}@${v}`) });
      const sha = `sha${ci.pushes.length}`;
      runs.set(sha, { left: pending, broken: Object.entries(bad).find(([n, v]) => pins[n] === v)?.[0] });
      return { ok: true, sha };
    },
    status: async (sha) => {
      await Promise.resolve();
      const run = runs.get(sha);
      if (!run) throw new Error(`no commit ${sha}`);
      const url = `https://ci.test/runs/${sha}`;
      if (run.left > 0) {
        run.left -= 1;
        return { state: 'pending', url };
      }
      if (red) {
        const log = `CI run: ${url}\nfailed job: hub browser\nlocator.evaluate: AbortError: The user aborted a request.`;
        return { state: 'failed', url, log };
      }
      if (!run.broken) return { state: 'passed', url };
      const log = `CI run: ${url}\nfailed job: tests (apps/host)\n(fail) ${run.broken} broke the queue tests`;
      return { state: 'failed', url, log };
    },
    remove: async (branch) => {
      await Promise.resolve();
      ci.removed.push(branch);
    },
  };
  return ci;
}

// The job's calls: each wait passes on a fake clock, as the delayed job comes back.
async function untilDone(
  host: Host,
  env: DepsEnv,
  max = 40,
): Promise<{ report: Report; calls: number; note?: string }> {
  let at = NOW;
  const timed: DepsEnv = { ...env, now: () => at };
  for (let calls = 1; calls <= max; calls += 1) {
    const got = await depsUpgrade(host, timed);
    if ('report' in got) return { ...got, calls };
    at = got.wait.until;
  }
  throw new Error('the run never ended');
}

const heldIn = (env: DepsEnv): Record<string, Held> =>
  JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;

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

  test('all passing together: checked here, one CI run on a branch of the release, then the overlay', async () => {
    const fake = fakeHost();
    const ci = fakeCi();
    const env = envOf(fake, ci);
    const { report, calls } = await untilDone(fake.host, env);
    expect(calls).toBe(2); // CI was still running at the first look: the job waited once
    expect(report.upgraded.map((c) => `${c.name}@${c.to}`)).toEqual([
      'bullmq@6.8.0',
      'zod@4.7.0',
      'filebrowser@gtstef/filebrowser:2.1.0-stable',
    ]);
    expect(report.held).toEqual([]);
    expect(ci.pushes).toHaveLength(1);
    expect(ci.pushes[0]?.base).toBe(COMMIT);
    expect(ci.pushes[0]?.branch).toMatch(/^deps\/2026-12-03-[0-9a-f]{8}$/);
    expect(ci.pushes[0]?.message).toBe(
      'build(deps): bullmq 6.8.0, zod 4.7.0, filebrowser gtstef/filebrowser:2.1.0-stable',
    );
    expect(ci.removed).toEqual(ci.pushes.slice(0, 1).map((p) => p.branch));
    // only the quick check ran here, capped: an install and a typecheck, never a suite
    const ran = fake.calls.map((c) => c.cmd.join(' '));
    expect(ran.some((c) => c.startsWith('systemd-run --quiet --scope') && c.endsWith('bun install'))).toBe(true);
    expect(ran.some((c) => c.startsWith('systemd-run --wait') && c.endsWith('run typecheck'))).toBe(true);
    expect(ran.filter((c) => /check\.sh|bun test|vitest|verify/.test(c))).toEqual([]);
    const overlay = join(env.dir, 'overlay');
    expect(JSON.parse(readFileSync(join(overlay, 'overlay.json'), 'utf8'))).toMatchObject({
      npm: { bullmq: '6.8.0', zod: '4.7.0' },
      bun: null,
      images: { filebrowser: 'gtstef/filebrowser:2.1.0-stable' },
      builds: {},
    });
    expect(readFileSync(join(overlay, 'apps/host/package.json'), 'utf8')).toContain('"zod": "4.7.0"');
    expect(versionsOf(overlay).images['filebrowser']).toBe('gtstef/filebrowser:2.1.0-stable');
    for (const left of ['scratch', 'tried', 'passing', 'run.json']) expect(existsSync(join(env.dir, left))).toBe(false);
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ title: '3 dependencies upgraded', ok: true });
  });

  test('one bad package holds back only itself, with its CI run and failed test; tried again only when newer', async () => {
    const fake = fakeHost();
    const ci = fakeCi({ bullmq: '6.8.0' }, 0);
    const env = envOf(fake, ci);
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod', 'filebrowser']);
    expect(report.held.map((c) => [c.name, c.to, c.check])).toEqual([['bullmq', '6.8.0', 'ci']]);
    // together, the base alone once (its verdict kept for the run), then each alone on top of what passed: one CI run
    // each, every branch deleted after
    expect(ci.pushes.map((p) => p.pins.filter((x) => /bullmq@6.8|zod@4.7|filebrowser@.*2.1/.test(x)))).toEqual([
      ['bullmq@6.8.0', 'zod@4.7.0', 'filebrowser@gtstef/filebrowser:2.1.0-stable'],
      [],
      ['bullmq@6.8.0'],
      ['zod@4.7.0'],
      ['zod@4.7.0', 'filebrowser@gtstef/filebrowser:2.1.0-stable'],
    ]);
    expect(ci.pushes.filter((p) => p.branch.endsWith('-control')).map((p) => [p.base, p.message])).toEqual([
      [COMMIT, 'build(deps): control, without bullmq 6.8.0, zod 4.7.0, filebrowser gtstef/filebrowser:2.1.0-stable'],
    ]);
    expect(ci.removed).toEqual(ci.pushes.map((p) => p.branch));
    const held = heldIn(env);
    expect(held['npm:bullmq']).toMatchObject({ version: '6.8.0', check: 'ci', url: 'https://ci.test/runs/sha3' });
    expect(held['npm:bullmq']?.log).toContain('(fail) bullmq broke the queue tests');
    expect(held['npm:bullmq']?.log).toContain('failed job: tests (apps/host)');
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ title: '2 upgraded, 1 held back', ok: true });
    expect(fake.host.store.events(['deps'])[0]?.detail).toContain('held back: bullmq 6.8.0 (ci)');

    // the next day on the same agentlab: nothing new for bullmq, so it isn't tried again
    expect(held['npm:bullmq']?.release).toBe(releaseOf(env));
    const names = async (e: DepsEnv) => (await candidates(fake.host, e, held)).map((c) => c.name);
    expect(await names(env)).not.toContain('bullmq');
    // a newer agentlab may carry the fix: tried again
    expect(await names({ ...env, release: join(env.dir, 'overlay') })).toContain('bullmq');
  });

  test('CI red without any upgrade: the base’s failure holds nothing, the run ends saying so, naming the job and its run', async () => {
    const fake = fakeHost();
    const ci = fakeCi({}, 0, undefined, true);
    const env = envOf(fake, ci);
    mkdirSync(env.dir, { recursive: true });
    const kept = { version: '1.95.1', check: 'ci', log: 'broke', at: 1, checks: CHECKS, release: releaseOf(env) };
    writeFileSync(join(env.dir, 'held.json'), JSON.stringify({ 'npm:oxlint': kept }));
    const why =
      'CI failed on agentlab itself, without any upgrade (hub browser): no upgrade is at fault, so nothing is held and all are tried again at the next run: https://ci.test/runs/sha2';
    // no failed job: agentlab's own CI failing is said, as the job's end
    const ended = await untilDone(fake.host, env);
    expect(ended.note).toBe(why);
    expect(ended.report).toEqual({ upgraded: [], held: [], deferred: [] });
    // the set, then the base alone: never each upgrade alone
    expect(ci.pushes.map((p) => p.pins.filter((x) => /bullmq@6.8|zod@4.7|filebrowser@.*2.1/.test(x)))).toEqual([
      ['bullmq@6.8.0', 'zod@4.7.0', 'filebrowser@gtstef/filebrowser:2.1.0-stable'],
      [],
    ]);
    expect(ci.pushes[1]?.branch).toMatch(/^deps\/2026-12-03-[0-9a-f]{8}-control$/);
    expect(ci.removed).toEqual(ci.pushes.map((p) => p.branch));
    expect(heldIn(env)).toEqual({ 'npm:oxlint': kept });
    const status = JSON.parse(readFileSync(join(env.dir, 'status.json'), 'utf8')) as Record<string, unknown>;
    expect(status).toMatchObject({ state: 'base_failed', upgraded: [], held: [], error: why });
    for (const left of ['scratch', 'tried', 'passing', 'control', 'run.json']) {
      expect(existsSync(join(env.dir, left))).toBe(false);
    }
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({
      title: 'CI failed without any upgrade: tried again at the next run',
      detail: why,
      ok: true,
    });
    // the next run tries them all again
    const next = (await candidates(fake.host, env, heldIn(env))).map((c) => c.name);
    for (const name of ['bullmq', 'zod', 'filebrowser']) expect(next).toContain(name);
  });

  test('a restart while CI runs carries on waiting for that run: it never pushes again', async () => {
    const fake = fakeHost();
    const ci = fakeCi({}, 3);
    const env = envOf(fake, ci);
    const first = await depsUpgrade(fake.host, { ...env, now: () => NOW });
    expect(first).toEqual({ wait: { until: NOW + CI_POLL_MS, why: `CI on ${ci.pushes[0]?.branch ?? ''}` } });
    const saved = JSON.parse(readFileSync(join(env.dir, 'run.json'), 'utf8')) as SavedRun;
    expect(saved.state).toBe('awaiting_ci');
    expect(saved.context.sha).toBe('sha1');
    // a new process (the host restarted), the same state folder
    const again = await depsUpgrade(fake.host, { ...envOf(fake, ci), release: env.release, now: () => NOW + 60_000 });
    expect('wait' in again).toBe(true);
    expect(ci.pushes).toHaveLength(1);
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded).toHaveLength(3);
    expect(ci.pushes).toHaveLength(1);
  });

  test('agentlab updated while CI ran: that branch is deleted and the run starts over on the new release', async () => {
    const fake = fakeHost();
    const ci = fakeCi({}, 5);
    const env = envOf(fake, ci);
    await depsUpgrade(fake.host, { ...env, now: () => NOW });
    const newer = release('1'.repeat(40));
    const got = await depsUpgrade(fake.host, { ...env, release: newer, now: () => NOW });
    expect('wait' in got).toBe(true);
    expect(ci.removed).toEqual(ci.pushes.slice(0, 1).map((p) => p.branch));
    expect(ci.pushes.map((p) => p.base)).toEqual([COMMIT, '1'.repeat(40)]);
  });

  test('a check that fails here never reaches CI: held with that check and its lines', async () => {
    const fake = fakeHost();
    fake.answer = (cmd, opts) => {
      const zod = pinned(String(opts.cwd ?? '')).get('zod');
      return cmd.at(-1) === 'typecheck' && zod === '4.7.0'
        ? { code: 2, out: "apps/host/src/x.ts(3,7): error TS2322: zod's types moved" }
        : { code: 0, out: '' };
    };
    const ci = fakeCi({}, 0);
    const env = envOf(fake, ci);
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['bullmq', 'filebrowser']);
    expect(report.held.map((c) => [c.name, c.check])).toEqual([['zod', 'typecheck']]);
    expect(ci.pushes).toHaveLength(2); // bullmq alone, then filebrowser on top: zod never left the host
    expect(heldIn(env)['npm:zod']?.log).toContain('error TS2322');
  });

  test('no sign-in to push with: the run fails saying so, holds nothing and leaves no run behind', async () => {
    const fake = fakeHost();
    const env = envOf(fake, 'no home to push from: set [updates] deps_git_home');
    expect((await rejection(untilDone(fake.host, env))).message).toBe(
      'could not push the branch for CI: no home to push from: set [updates] deps_git_home',
    );
    const status = JSON.parse(readFileSync(join(env.dir, 'status.json'), 'utf8')) as Record<string, unknown>;
    expect(status).toMatchObject({ state: 'failed', upgraded: [], held: [] });
    expect(heldIn(env)).toEqual({});
    expect(existsSync(join(env.dir, 'run.json'))).toBe(false);
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ title: 'Dependency run failed', ok: false });
  });

  test('a push that keeps failing is tried again later, a capped number of times', async () => {
    const fake = fakeHost();
    const env = envOf(fake, fakeCi({}, 0, 'remote: Permission denied'));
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

  test('CI that never finishes ends the run after its time, its branch deleted, nothing held', async () => {
    const fake = fakeHost();
    const ci = fakeCi({}, 1000);
    const env = envOf(fake, ci);
    expect((await rejection(untilDone(fake.host, env, 200))).message).toMatch(
      /did not finish within 2 h: https:\/\/ci\.test\/runs\/sha1$/,
    );
    expect(ci.removed).toEqual(ci.pushes.slice(0, 1).map((p) => p.branch));
    expect(heldIn(env)).toEqual({});
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ title: 'CI did not finish: nothing taken', ok: false });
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
    const ci = fakeCi({}, 0);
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

  test('what only older checks held back is tried again; what these checks held stays held', async () => {
    const fake = fakeHost();
    const ci = fakeCi({}, 0);
    const env = envOf(fake, ci);
    mkdirSync(env.dir, { recursive: true });
    const stale = { check: 'verify', log: '', at: 1 };
    writeFileSync(
      join(env.dir, 'held.json'),
      JSON.stringify({
        'npm:zod': { ...stale, version: '4.7.0', checks: CHECKS - 1 },
        'image:filebrowser': { ...stale, version: 'gtstef/filebrowser:2.1.0-stable' },
        'npm:bullmq': { ...stale, version: '6.8.0', log: 'broke', checks: CHECKS, release: releaseOf(env) },
      }),
    );
    const { report } = await untilDone(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod', 'filebrowser']);
    expect(ci.pushes[0]?.pins).toEqual([
      'oxlint@1.95.0',
      'bullmq@6.7.10',
      'zod@4.7.0',
      'filebrowser@gtstef/filebrowser:2.1.0-stable',
      'valkey@valkey/valkey:9.2.0-alpine',
    ]);
    expect(Object.keys(heldIn(env))).toEqual(['npm:bullmq']);
  });

  test('up to date says so, and pushes nothing', async () => {
    const fake = fakeHost();
    const ci = fakeCi();
    const env = envOf(fake, ci, sources({ bullmq: { '6.7.10': daysAgo(40) }, zod: {}, oxlint: {} }));
    expect(await depsUpgrade(fake.host, env)).toEqual({ report: { upgraded: [], held: [], deferred: [] } });
    expect(fake.host.store.events(['deps'])[0]?.title).toBe('Dependencies up to date');
    expect(existsSync(join(env.dir, 'overlay'))).toBe(false);
    expect(ci.pushes).toEqual([]);
  });

  test('a run that took nothing and held some back failed; the title says what happened', () => {
    const c = { kind: 'npm' as const, name: 'zod', from: '4.6.0', to: '4.7.0' };
    expect(depsTitle({ upgraded: [], held: [{ ...c, check: 'ci' }], deferred: [] })).toBe('1 held back, none upgraded');
    expect(depsTitle({ upgraded: [c], held: [], deferred: [] })).toBe('1 dependency upgraded');
    expect(depsTitle({ upgraded: [c, c], held: [{ ...c, check: 'ci' }], deferred: [] })).toBe(
      '2 upgraded, 1 held back',
    );
  });
});
