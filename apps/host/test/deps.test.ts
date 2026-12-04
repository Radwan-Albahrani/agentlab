// The daily dependency upgrade (new in the TypeScript host): the 7-day grace per source, the overlay it accepts, and the
// bisect that holds back only what fails.
import { describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCandidate,
  bunCandidate,
  GRACE_MS,
  imageCandidate,
  npmCandidate,
  type Sources,
} from '../src/deps/sources.ts';
import {
  candidates,
  CHECKS,
  depsTitle,
  depsUpgrade,
  pinned,
  prepare,
  releaseOf,
  sandboxed,
  testDirs,
  versionsOf,
  type DepsEnv,
  type Held,
} from '../src/deps/upgrade.ts';
import { fakeHost, type Fake } from './helpers.ts';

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

// A release folder: the workspace's manifests, its lock, Bun's version and the third-party pins.
function release(): string {
  const root = mkdtempSync(join(tmpdir(), 'release-'));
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

test('the test suites run one at a time, each workspace part with tests and the scripts', () => {
  expect(testDirs(release())).toEqual(['apps/host', 'scripts']);
});

test('a check runs capped in the agents’ pool, unable to reach the network, with the Bun it is given', () => {
  const argv = sandboxed('/data/state/deps/scratch', '/data/state/deps/bun/1.4.6/bun-linux-x64/bun', 'hub/web', [
    'run',
    'verify',
  ]);
  const props = argv.flatMap((a, i) => (argv[i - 1] === '-p' ? [a] : []));
  for (const p of [
    'Slice=agentlab.slice',
    'MemoryHigh=5G',
    'MemoryMax=6G',
    'MemorySwapMax=0',
    'CPUWeight=20',
    'DynamicUser=yes',
    'PrivateNetwork=yes',
    'BindPaths=/data/state/deps/scratch:/run/deps-check',
    'BindReadOnlyPaths=/data/state/deps/bun/1.4.6/bun-linux-x64:/run/deps-bun',
    'WorkingDirectory=/run/deps-check/hub/web',
  ]) {
    expect(props).toContain(p);
  }
  expect(argv).toContain('PATH=/run/deps-bun:/usr/local/bin:/usr/bin:/bin');
  expect(argv.slice(-4)).toEqual(['/usr/bin/env', '/run/deps-bun/bun', 'run', 'verify']);
  expect(argv).not.toContain('--quiet'); // systemd says how a unit that printed nothing ended
});

test('pinned versions across the workspace, the highest where two differ; links are not ours to move', () => {
  const root = release();
  expect(Object.fromEntries(pinned(root))).toEqual({ oxlint: '1.95.0', bullmq: '6.7.10', zod: '4.6.7' });
  expect(versionsOf(root).images['valkey']).toBe('valkey/valkey:9.2.0-alpine');
});

test('the scratch copy gets the set applied to every manifest and pin', () => {
  const root = release();
  const env: DepsEnv = { release: root, dir: mkdtempSync(join(tmpdir(), 'deps-')), sources: sources({}), bun: 'bun' };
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

test('a release reached through its `current` link is copied, never written to', () => {
  const root = release();
  const before = readFileSync(join(root, 'versions.json'), 'utf8');
  const link = join(mkdtempSync(join(tmpdir(), 'deps-rel-')), 'current');
  symlinkSync(root, link);
  const env: DepsEnv = { release: link, dir: mkdtempSync(join(tmpdir(), 'deps-')), sources: sources({}), bun: 'bun' };
  const scratch = prepare(env, [{ kind: 'image', name: 'valkey', from: 'a', to: 'valkey/valkey:9.2.1-alpine' }]);
  expect(lstatSync(scratch).isSymbolicLink()).toBe(false);
  expect(versionsOf(scratch).images['valkey']).toBe('valkey/valkey:9.2.1-alpine');
  expect(readFileSync(join(root, 'versions.json'), 'utf8')).toBe(before);
});

// Installs always work; the tests fail while the scratch copy pins any of `bad`. Each verify run records the pins.
function checksFailWith(fake: Fake, bad: Record<string, string>): string[][] {
  const tried: string[][] = [];
  fake.answer = (cmd, opts) => {
    if (cmd[1] === 'install') return { code: 0, out: 'installed' };
    const pins = Object.fromEntries(pinned(String(opts.cwd ?? '')));
    if (cmd[0] === 'systemd-run' && cmd.at(-1) === 'verify') {
      tried.push(Object.entries(pins).map(([n, v]) => `${n}@${v}`));
    }
    const broken = Object.entries(bad).find(([n, v]) => pins[n] === v);
    return broken && cmd[0]?.endsWith('scripts/check.sh') && cmd[1] === 'tests'
      ? { code: 1, out: `1 fail\n${broken[0]} broke the queue tests` }
      : { code: 0, out: '' };
  };
  return tried;
}

describe('the upgrade', () => {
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

  test('all passing together become the accepted overlay, the Files app’s new pin with them', async () => {
    const fake = fakeHost();
    checksFailWith(fake, {});
    const env: DepsEnv = {
      release: release(),
      dir: join(fake.host.paths.state, 'deps'),
      sources: registry(),
      bun: 'bun',
    };
    const report = await depsUpgrade(fake.host, env);
    expect(report.upgraded.map((c) => `${c.name}@${c.to}`)).toEqual([
      'bullmq@6.8.0',
      'zod@4.7.0',
      'filebrowser@gtstef/filebrowser:2.1.0-stable',
    ]);
    expect(report.held).toEqual([]);
    const overlay = join(env.dir, 'overlay');
    expect(JSON.parse(readFileSync(join(overlay, 'overlay.json'), 'utf8'))).toMatchObject({
      npm: { bullmq: '6.8.0', zod: '4.7.0' },
      bun: null,
      images: { filebrowser: 'gtstef/filebrowser:2.1.0-stable' },
      builds: {},
    });
    expect(readFileSync(join(overlay, 'apps/host/package.json'), 'utf8')).toContain('"zod": "4.7.0"');
    expect(versionsOf(overlay).images['filebrowser']).toBe('gtstef/filebrowser:2.1.0-stable');
    expect(existsSync(join(env.dir, 'scratch'))).toBe(false);
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ title: '3 dependencies upgraded', ok: true });
  });

  test('one bad package holds back only itself, with the check and its last lines; tried again only when newer', async () => {
    const fake = fakeHost();
    const tried = checksFailWith(fake, { bullmq: '6.8.0' });
    const env: DepsEnv = {
      release: release(),
      dir: join(fake.host.paths.state, 'deps'),
      sources: registry(),
      bun: 'bun',
    };
    const report = await depsUpgrade(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod', 'filebrowser']);
    expect(report.held.map((c) => [c.name, c.to, c.check])).toEqual([['bullmq', '6.8.0', 'test']]);
    const held = JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;
    expect(held['npm:bullmq']).toMatchObject({ version: '6.8.0', check: 'test' });
    expect(held['npm:bullmq']?.log).toContain('bullmq broke the queue tests');
    // together, then each package alone on the passing set; the Files app's pin is not the workspace's to check
    expect(tried.length).toBe(3);
    // some taken, one held: the run did its job, said plainly
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ title: '2 upgraded, 1 held back', ok: true });
    expect(fake.host.store.events(['deps'])[0]?.detail).toContain('held back: bullmq 6.8.0 (test)');

    // the next day on the same agentlab: nothing new for bullmq, so it isn't tried again
    expect(held['npm:bullmq']?.release).toBe(releaseOf(env));
    const names = async (e: DepsEnv) => (await candidates(fake.host, e, held)).map((c) => c.name);
    expect(await names(env)).not.toContain('bullmq');
    // a newer agentlab may carry the fix: tried again
    expect(await names({ ...env, release: join(env.dir, 'overlay') })).toContain('bullmq');
  });

  test('a run that took nothing and held some back failed; the title says what happened', () => {
    const c = { kind: 'npm' as const, name: 'zod', from: '4.6.0', to: '4.7.0' };
    expect(depsTitle({ upgraded: [], held: [{ ...c, check: 'verify' }] })).toBe('1 held back, none upgraded');
    expect(depsTitle({ upgraded: [c], held: [] })).toBe('1 dependency upgraded');
    expect(depsTitle({ upgraded: [c, c], held: [{ ...c, check: 'test' }] })).toBe('2 upgraded, 1 held back');
  });

  test("a newer Bun it can't verify is held, with why", async () => {
    const fake = fakeHost();
    checksFailWith(fake, {});
    const src = sources({}, { 'oven-sh/bun': [{ tag_name: 'bun-v1.4.6', published_at: daysAgo(9) }] });
    const env: DepsEnv = { release: release(), dir: join(fake.host.paths.state, 'deps'), sources: src, bun: 'bun' };
    const report = await depsUpgrade(fake.host, env);
    expect(report.held).toEqual([{ kind: 'bun', name: 'bun', from: '1.4.5', to: '1.4.6', check: 'download' }]);
    const held = JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;
    expect(held['bun:bun']?.log).toContain('no Bun release key');
  });

  test('a check that dies silently is held with how it ended; images and build pins are not the workspace’s to check', async () => {
    const fake = fakeHost();
    fake.answer = (cmd) => (cmd[0] === 'systemd-run' ? { code: 200, out: '' } : { code: 0, out: '' });
    const env: DepsEnv = {
      release: release(),
      dir: join(fake.host.paths.state, 'deps'),
      sources: registry(),
      bun: 'bun',
    };
    const report = await depsUpgrade(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['filebrowser']);
    expect(report.held.map((c) => [c.name, c.check])).toEqual([
      ['bullmq', 'verify'],
      ['zod', 'verify'],
    ]);
    const held = JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;
    expect(held['npm:zod']).toMatchObject({ checks: CHECKS, log: 'exited with code 200 and printed nothing' });
    expect(versionsOf(join(env.dir, 'overlay')).images['filebrowser']).toBe('gtstef/filebrowser:2.1.0-stable');
  });

  test('only pins moved: no install and no checks, straight into the overlay', async () => {
    const fake = fakeHost();
    const env: DepsEnv = {
      release: release(),
      dir: join(fake.host.paths.state, 'deps'),
      sources: sources(
        { bullmq: { '6.7.10': daysAgo(40) }, zod: {}, oxlint: {} },
        { 'gtsteffaniak/filebrowser': FILEBROWSER },
        ['gtstef/filebrowser:2.1.0-stable'],
      ),
      bun: 'bun',
    };
    const report = await depsUpgrade(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['filebrowser']);
    expect(fake.calls).toEqual([]);
    expect(readFileSync(join(env.dir, 'overlay', 'bun.lock'), 'utf8')).toBe('{}\n');
  });

  test('what only older checks held back is tried again; what these checks held stays held', async () => {
    const fake = fakeHost();
    const tried = checksFailWith(fake, {});
    const env: DepsEnv = {
      release: release(),
      dir: join(fake.host.paths.state, 'deps'),
      sources: registry(),
      bun: 'bun',
    };
    mkdirSync(env.dir, { recursive: true });
    const stale = { check: 'verify', log: '', at: 1 };
    writeFileSync(
      join(env.dir, 'held.json'),
      JSON.stringify({
        'npm:zod': { ...stale, version: '4.7.0' },
        'image:filebrowser': { ...stale, version: 'gtstef/filebrowser:2.1.0-stable' },
        'npm:bullmq': { ...stale, version: '6.8.0', log: 'broke', checks: CHECKS, release: releaseOf(env) },
      }),
    );
    const report = await depsUpgrade(fake.host, env);
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod', 'filebrowser']);
    expect(tried).toEqual([['oxlint@1.95.0', 'bullmq@6.7.10', 'zod@4.7.0']]);
    const held = JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;
    expect(Object.keys(held)).toEqual(['npm:bullmq']);
  });

  test('up to date says so', async () => {
    const fake = fakeHost();
    checksFailWith(fake, {});
    const env: DepsEnv = {
      release: release(),
      dir: join(fake.host.paths.state, 'deps'),
      sources: sources({ bullmq: { '6.7.10': daysAgo(40) }, zod: {}, oxlint: {} }),
      bun: 'bun',
    };
    expect(await depsUpgrade(fake.host, env)).toEqual({ upgraded: [], held: [] });
    expect(fake.host.store.events(['deps'])[0]?.title).toBe('Dependencies up to date');
    expect(existsSync(join(env.dir, 'overlay'))).toBe(false);
  });
});
