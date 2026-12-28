// The store's rules without a link: who may see a build, who is building a missing one, what is refused and what is
// cleaned away.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILD_CLAIM_MS, BUILD_UNUSED_MS } from '@agentlab/core/build-rules';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { Context, Effect } from 'effect';
import { builds, BuildsService } from '#backend/src/features/builds/index.ts';
import { world } from '#tests/backend/support/docket/helpers.ts';
import { clusterOf } from '#tests/backend/support/docket/memory.ts';

const KEY = 'a1'.repeat(32);
const OTHER_KEY = 'b2'.repeat(32);
const at = { repo: 'acme/api', key: KEY, holder: 'chat-1' };

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function store(full = false) {
  const dir = mkdtempSync(join(tmpdir(), 'builds-'));
  folders.push(dir);
  const w = world(
    clusterOf([
      ['sam', 'sam@example.com'],
      ['sam-two', 'Sam@Example.com'],
      ['alex', 'alex@example.com'],
      ['noah', 'noah@example.com'],
    ]),
    undefined,
    undefined,
    { dir, secrets: '', full: () => full },
  );
  const service = Context.get(w.services, BuildsService);
  const run = Effect.runPromise;
  const set = (over: Partial<ClusterJson['builds']>) => {
    w.cluster.value = { ...w.cluster.value, builds: { ...w.cluster.value.builds, ...over } };
  };
  // a build already handed in
  const have = (owner: string, key = KEY, size = 1000, usedMs = w.clock.now) => {
    const file = `${owner.split('@')[0]}-${key.slice(0, 4)}`;
    writeFileSync(join(dir, file), 'x');
    w.ctx.db
      .insert(builds)
      .values({
        owner,
        repo: 'acme/api',
        key,
        file,
        name: 'app.apk',
        size,
        sha256: 'ff',
        agent: owner.replace(/@.*/, ''),
        note: '',
        madeMs: usedMs,
        usedMs,
      })
      .run();
    return join(dir, file);
  };
  const ask = (agent: string, claim = false, key = KEY, holder = 'chat-1') =>
    run(service.get(agent, { ...at, key, holder, claim, ticket: 't' }));
  const offer = (agent: string, size = 1000, key = KEY) =>
    run(service.put(agent, { ...at, key, ticket: 't', name: 'app.apk', size, sha256: 'ee', note: '' }));
  return { w, dir, service, run, set, have, ask, offer };
}

const MISSING = { state: 'missing', claimed: false } as const;

describe('who sees a build', () => {
  test('under person, another person’s build and claim are as if not there', async () => {
    const s = store();
    s.have('sam@example.com');
    await s.ask('sam', true, OTHER_KEY);
    expect(await s.ask('alex')).toEqual(MISSING);
    expect(await s.ask('alex', false, OTHER_KEY)).toEqual(MISSING);
    expect(await s.run(s.service.list('alex'))).toEqual({ state: 'done', builds: [] });
    expect(await s.run(s.service.drop('alex', at))).toEqual({ state: 'done', found: false });
    expect((await s.run(s.service.list('sam-two'))).builds).toHaveLength(1);
  });

  test('under everyone, the very key finds another person’s, after your own', async () => {
    const s = store();
    s.set({ share: 'everyone' });
    s.have('sam@example.com');
    const found = await s.ask('alex');
    expect(found).toMatchObject({ state: 'found', person: 'sam@example.com' });
    expect(found.agent).toBeUndefined();
    s.have('alex@example.com');
    expect(await s.ask('alex')).toMatchObject({ state: 'found', agent: 'alex' });
    expect(await s.ask('noah', false, OTHER_KEY)).toEqual(MISSING);
    expect((await s.run(s.service.list('noah'))).builds).toEqual([]);
  });

  test('off answers every call with off, and an unknown agent is refused', async () => {
    const s = store();
    s.have('sam@example.com');
    s.set({ share: 'off' });
    expect(await s.ask('sam')).toEqual({ state: 'off', claimed: false });
    expect(await s.offer('sam')).toEqual({ state: 'off' });
    expect(await s.run(s.service.list('sam'))).toEqual({ state: 'off', builds: [] });
    await expect(s.ask('nobody')).rejects.toThrow('not an agent');
  });
});

describe('claims', () => {
  test('one of several simultaneous askers gets it, and keeps it when it asks again', async () => {
    const s = store();
    const askers = await Promise.all([
      s.ask('sam', true, KEY, 'chat-1'),
      s.ask('sam', true, KEY, 'chat-2'),
      s.ask('sam-two', true),
    ]);
    expect(askers.map((a) => a.state).sort()).toEqual(['building', 'building', 'missing']);
    expect(askers[1]).toMatchObject({ claimed: false, agent: 'sam' });
    expect(await s.ask('sam', true)).toEqual({ state: 'missing', claimed: true });
  });

  test('it ends after 90 minutes, by a release of its own agent, or by the hand-in', async () => {
    const s = store();
    await s.ask('sam', true);
    s.w.tick(BUILD_CLAIM_MS - 1000);
    expect((await s.ask('sam-two', true)).state).toBe('building');
    s.w.tick(2000);
    expect(await s.ask('sam-two', true)).toEqual({ state: 'missing', claimed: true });
    expect(await s.run(s.service.release('sam', at))).toEqual({ state: 'done', found: false });
    expect((await s.ask('sam')).state).toBe('building');
    expect(await s.run(s.service.release('sam-two', at))).toEqual({ state: 'done', found: true });
    expect(await s.ask('sam', true)).toEqual({ state: 'missing', claimed: true });
    s.have('sam@example.com');
    expect(await s.offer('sam')).toEqual({ state: 'exists' });
    expect(await s.run(s.service.release('sam', at))).toEqual({ state: 'done', found: false });
  });

  test('under everyone, another person’s claim names that person', async () => {
    const s = store();
    s.set({ share: 'everyone' });
    await s.ask('sam', true);
    expect(await s.ask('alex', true)).toMatchObject({ state: 'building', person: 'sam@example.com' });
  });
});

describe('taking a build', () => {
  test('the first write wins', async () => {
    const s = store();
    const file = s.have('sam@example.com');
    expect(await s.offer('sam-two', 5)).toEqual({ state: 'exists' });
    expect(await s.ask('sam')).toMatchObject({ state: 'found', size: 1000, sha256: 'ff' });
    expect(existsSync(file)).toBe(true);
  });

  test('a file over max_file or over the whole store is refused, and so is a full disk', async () => {
    const s = store();
    s.set({ max_file: '1k' });
    await expect(s.offer('sam', 2048)).rejects.toThrow('at most');
    s.set({ max_file: '1G', max_size: '1k' });
    await expect(s.offer('sam', 2048)).rejects.toThrow('at most');
    await expect(store(true).offer('sam')).rejects.toThrow('too full');
  });
});

describe('cleaning', () => {
  test('past its size the least recently used go first', async () => {
    const s = store();
    s.set({ max_size: '3k' });
    const old = s.have('sam@example.com', KEY, 1500, s.w.clock.now - 3000);
    const used = s.have('alex@example.com', OTHER_KEY, 1500, s.w.clock.now - 2000);
    const fresh = s.have('noah@example.com', KEY, 1500, s.w.clock.now - 1000);
    await s.run(s.service.clean());
    expect([old, used, fresh].map((f) => existsSync(f))).toEqual([false, true, true]);
    await s.run(s.service.clean(1500)); // room for one more
    expect([used, fresh].map((f) => existsSync(f))).toEqual([false, true]);
  });

  test('unused for 30 days goes, however much room there is', async () => {
    const s = store();
    const old = s.have('sam@example.com', KEY, 10, s.w.clock.now - BUILD_UNUSED_MS - 1);
    const kept = s.have('sam@example.com', OTHER_KEY, 10, s.w.clock.now - BUILD_UNUSED_MS + 60_000);
    await s.run(s.service.clean());
    expect([existsSync(old), existsSync(kept)]).toEqual([false, true]);
    expect((await s.run(s.service.list('sam'))).builds.map((b) => b.key)).toEqual([OTHER_KEY]);
  });

  test('a start removes leftovers and rows without their file', async () => {
    const s = store();
    writeFileSync(join(s.dir, 'cut.part'), 'half');
    const gone = s.have('sam@example.com');
    rmSync(gone);
    await s.run(s.service.start);
    expect(existsSync(join(s.dir, 'cut.part'))).toBe(false);
    expect((await s.run(s.service.list('sam'))).builds).toEqual([]);
  });
});
