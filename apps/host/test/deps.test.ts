// The daily dependency upgrade (new in the TypeScript host): the 7-day grace per source, the overlay it accepts, and the
// bisect that holds back only what fails.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bunCandidate, GRACE_MS, npmCandidate, valkeyCandidate, type Sources } from '../src/deps/sources.ts';
import { depsUpgrade, pinned, prepare, valkeyOf, type DepsEnv, type Held } from '../src/deps/upgrade.ts';
import { fakeHost, type Fake } from './helpers.ts';

const NOW = Date.parse('2026-12-03T00:00:00Z');
const daysAgo = (d: number): string => new Date(NOW - d * 86_400_000).toISOString();

// Registries answering from tables: npm packuments' `time`, GitHub's releases, Docker Hub's tags.
function sources(
  npm: Record<string, Record<string, string>>,
  bun: { tag_name: string; published_at: string }[] = [],
  valkey: { name: string; tag_last_pushed: string }[] = [],
): Sources {
  const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });
  return {
    npm: 'https://npm.test',
    github: 'https://gh.test',
    dockerHub: 'https://hub.test',
    fetch: (url) => {
      if (url.startsWith('https://npm.test/')) {
        const name = decodeURIComponent(url.slice('https://npm.test/'.length));
        const time = npm[name];
        return Promise.resolve(time ? json({ time }) : new Response('not found', { status: 404 }));
      }
      if (url.startsWith('https://gh.test/'))
        return Promise.resolve(json(bun.map((r) => ({ ...r, prerelease: false, draft: false }))));
      if (url.startsWith('https://hub.test/')) return Promise.resolve(json({ results: valkey }));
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

  test('Bun: its GitHub releases; Valkey: its alpine tags', async () => {
    const src = sources(
      {},
      [
        { tag_name: 'bun-v1.4.5', published_at: daysAgo(14) },
        { tag_name: 'bun-v1.4.6', published_at: daysAgo(8) },
        { tag_name: 'bun-v1.5.0', published_at: daysAgo(3) },
      ],
      [
        { name: '9.2.0-alpine', tag_last_pushed: daysAgo(30) },
        { name: '9.2.1-alpine', tag_last_pushed: daysAgo(12) },
        { name: '9.3.0-alpine', tag_last_pushed: daysAgo(1) },
        { name: 'latest', tag_last_pushed: daysAgo(1) },
      ],
    );
    expect(await bunCandidate(src, '1.4.5', NOW)).toBe('1.4.6');
    expect(await valkeyCandidate(src, 'valkey/valkey:9.2.0-alpine', NOW)).toBe('valkey/valkey:9.2.1-alpine');
    expect(await valkeyCandidate(src, 'valkey/valkey:9.2.1-alpine', NOW)).toBeUndefined();
  });
});

// A release folder: the workspace's manifests, its lock, Bun's version and Valkey's image.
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
  write('packages/queue/src/server.ts', "export const VALKEY_IMAGE = 'valkey/valkey:9.2.0-alpine';\n");
  write('apps/host/package.json', JSON.stringify({ dependencies: { bullmq: '6.7.9', zod: '4.6.7' } }));
  write('bun.lock', '{}\n');
  write('.bun-version', '1.4.5\n');
  return root;
}

test('pinned versions across the workspace, the highest where two differ; links are not ours to move', () => {
  const root = release();
  expect(Object.fromEntries(pinned(root))).toEqual({ oxlint: '1.95.0', bullmq: '6.7.10', zod: '4.6.7' });
  expect(valkeyOf(root)).toBe('valkey/valkey:9.2.0-alpine');
});

test('the scratch copy gets the set applied to every manifest that pins it', () => {
  const root = release();
  const env: DepsEnv = { release: root, dir: mkdtempSync(join(tmpdir(), 'deps-')), sources: sources({}), bun: 'bun' };
  const scratch = prepare(env, [
    { kind: 'npm', name: 'bullmq', from: '6.7.10', to: '6.8.0' },
    { kind: 'valkey', name: 'valkey', from: 'a', to: 'valkey/valkey:9.2.1-alpine' },
  ]);
  const host = JSON.parse(readFileSync(join(scratch, 'apps/host/package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  expect(host.dependencies).toEqual({ bullmq: '6.8.0', zod: '4.6.7' });
  expect(readFileSync(join(scratch, 'valkey-image'), 'utf8')).toBe('valkey/valkey:9.2.1-alpine\n');
  expect(valkeyOf(scratch)).toBe('valkey/valkey:9.2.1-alpine');
});

// Installs always work; a check fails while the scratch copy pins any of `bad`.
function checksFailWith(fake: Fake, bad: Record<string, string>): string[][] {
  const tried: string[][] = [];
  fake.answer = (cmd, opts) => {
    if (cmd[1] === 'install') return { code: 0, out: 'installed' };
    if (cmd[0] !== 'systemd-run') return { code: 0, out: '' };
    const cwd = cmd.find((c) => c.startsWith('WorkingDirectory='))?.slice('WorkingDirectory='.length) ?? '';
    const pins = Object.fromEntries(pinned(cwd));
    if (cmd.at(-1) === 'verify') tried.push(Object.entries(pins).map(([n, v]) => `${n}@${v}`));
    const broken = Object.entries(bad).find(([n, v]) => pins[n] === v);
    return broken && cmd.at(-1) === 'test'
      ? { code: 1, out: `1 fail\n${broken[0]} broke the queue tests` }
      : { code: 0, out: String(opts.cwd ?? '') };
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
      [{ tag_name: 'bun-v1.4.5', published_at: daysAgo(30) }],
      [{ name: '9.2.0-alpine', tag_last_pushed: daysAgo(30) }],
    );

  test('all passing together become the accepted overlay', async () => {
    const fake = fakeHost();
    checksFailWith(fake, {});
    const env: DepsEnv = {
      release: release(),
      dir: join(fake.host.paths.state, 'deps'),
      sources: registry(),
      bun: 'bun',
    };
    const report = await depsUpgrade(fake.host, env);
    expect(report.upgraded.map((c) => `${c.name}@${c.to}`)).toEqual(['bullmq@6.8.0', 'zod@4.7.0']);
    expect(report.held).toEqual([]);
    const overlay = join(env.dir, 'overlay');
    expect(JSON.parse(readFileSync(join(overlay, 'overlay.json'), 'utf8'))).toMatchObject({
      npm: { bullmq: '6.8.0', zod: '4.7.0' },
      bun: null,
      valkey: null,
    });
    expect(readFileSync(join(overlay, 'apps/host/package.json'), 'utf8')).toContain('"zod": "4.7.0"');
    expect(existsSync(join(env.dir, 'scratch'))).toBe(false);
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ title: '2 dependencies upgraded', ok: true });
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
    expect(report.upgraded.map((c) => c.name)).toEqual(['zod']);
    expect(report.held.map((c) => [c.name, c.to, c.check])).toEqual([['bullmq', '6.8.0', 'test']]);
    const held = JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;
    expect(held['npm:bullmq']).toMatchObject({ version: '6.8.0', check: 'test' });
    expect(held['npm:bullmq']?.log).toContain('bullmq broke the queue tests');
    expect(tried.length).toBe(4); // together, each alone on the passing set, then the passing set again
    expect(fake.host.store.events(['deps'])[0]).toMatchObject({ ok: false });
    expect(fake.host.store.events(['deps'])[0]?.detail).toContain('held back: bullmq 6.8.0 (test)');

    // the next day: nothing new for bullmq, so it isn't tried again
    tried.length = 0;
    const again = await depsUpgrade(fake.host, { ...env, release: join(env.dir, 'overlay') });
    expect(again.upgraded).toEqual([]);
    expect(tried).toEqual([]);
  });

  test("a newer Bun it can't verify is held, with why", async () => {
    const fake = fakeHost();
    checksFailWith(fake, {});
    const src = sources({}, [{ tag_name: 'bun-v1.4.6', published_at: daysAgo(9) }]);
    const env: DepsEnv = { release: release(), dir: join(fake.host.paths.state, 'deps'), sources: src, bun: 'bun' };
    const report = await depsUpgrade(fake.host, env);
    expect(report.held).toEqual([{ kind: 'bun', name: 'bun', from: '1.4.5', to: '1.4.6', check: 'download' }]);
    const held = JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8')) as Record<string, Held>;
    expect(held['bun:bun']?.log).toContain('no Bun release key');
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
