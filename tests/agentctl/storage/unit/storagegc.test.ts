// The Docker GC after every build and deploy and on `agentctl storage clean`: only agentlab's unused images and volumes
// go, the build cache is pruned to its cap, a dry run removes nothing; a build or an update past the budget is refused
// after cleaning, never before.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { summarize } from '@agentlab/core/storage';
import { SystemDf } from '@agentlab/platform/storage/docker';
import { storagegc as gc } from '#agentctl/src/features/safeguards/index.ts';
import * as util from '#agentctl/src/core/util.ts';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import { quiet, resolve } from '#tests/agentctl/support/helpers.ts';

const G = 2 ** 30;
const image = (Repository: string, Tag: string, ID: string, UniqueSize: string, Containers = '0') => ({
  ID,
  Repository,
  Tag,
  Size: UniqueSize,
  SharedSize: '0B',
  UniqueSize,
  Containers,
});
const df = SystemDf.parse({
  Images: [
    image('agentlab/agent', 'latest', 'sha256:agent', '5GB', '1'),
    image('agentlab/hub', 'test-1', 'sha256:test', '200MB'),
    image('<none>', '<none>', 'sha256:old', '1GB'),
    image('jellyfin/jellyfin', 'latest', 'sha256:jelly', '2GB'),
  ],
  Volumes: [
    { Name: 'agentlab-check-ts-cache', Labels: '', Size: '200MB', Links: '0' },
    { Name: 'media', Labels: '', Size: '1GB', Links: '0' },
  ],
  BuildCache: [{ Size: '10GB', InUse: 'false' }],
});

let calls: string[][] = [];

beforeEach(() => {
  quiet();
  calls = [];
  spyOn(gc.host, 'df').mockReturnValue(df);
  spyOn(util, 'run').mockImplementation((cmd) => {
    calls.push(cmd);
    if (cmd[1] === 'images') return cmd.includes('label=agentlab.source') ? [0, 'sha256:old\n'] : [0, ''];
    if (cmd[1] === 'builder') return [0, 'ID\tRECLAIMABLE\nabc\t1.9GB\nTotal:\t1.9GB'];
    return [0, ''];
  });
});

afterEach(() => {
  mock.restore();
  quiet();
});

const removals = (): string[][] => calls.filter((c) => c[1] !== 'images');

test("clean removes agentlab's unused images and volumes and prunes the cache to its cap, nothing else", async () => {
  const cfg = resolve();
  const got = await gc.clean(cfg, new Plan(false));
  expect(removals()).toEqual([
    ['docker', 'rmi', 'agentlab/hub:test-1'],
    ['docker', 'rmi', 'sha256:old'],
    ['docker', 'volume', 'rm', 'agentlab-check-ts-cache'],
    ['docker', 'builder', 'prune', '-f', '--max-used-space', String(gc.cacheCap(cfg))],
  ]);
  expect(got.build_cache).toBe(1.9e9);
  expect(got.freed).toBe(200e6 + 1e9 + 200e6 + 1.9e9);
  expect(OUT.messages.at(-1)).toBe('Docker: freed about 3.3 GB');
});

test("with agentlab's builder in the pool, its cache is what is measured and pruned", async () => {
  const cfg = resolve();
  spyOn(gc.host, 'cache').mockReturnValue({ builder: 'agentlab', bytes: 9e9 });
  await gc.clean(cfg, new Plan(false));
  expect(removals().at(-1)).toEqual([
    'docker',
    'buildx',
    'prune',
    '--builder',
    'agentlab',
    '-f',
    '--max-used-space',
    String(gc.cacheCap(cfg)),
  ]);
  spyOn(gc.host, 'cache').mockReturnValue({ builder: 'agentlab', bytes: 1e9 });
  calls = [];
  await gc.clean(cfg, new Plan(false));
  expect(removals().some((c) => c.includes('prune'))).toBe(false); // within its share
});

test('a dry run says what it would remove and removes nothing', async () => {
  const got = await gc.clean(resolve(), new Plan(true));
  expect(removals()).toEqual([]);
  expect(OUT.changes.map((c) => c.done)).toEqual([false, false, false, false]);
  expect(got.images.map((r) => r.name)).toEqual(['agentlab/hub:test-1', 'sha256:old']);
  expect(OUT.messages.at(-1)).toStartWith('Docker: would free about');
});

test('an image taken into use meanwhile stays; an older Docker prunes with --keep-storage', async () => {
  mock.restore();
  quiet();
  spyOn(gc.host, 'df').mockReturnValue(df);
  spyOn(util, 'run').mockImplementation((cmd) => {
    calls.push(cmd);
    if (cmd[1] === 'rmi' && cmd[2] === 'sha256:old') return [1, 'conflict: image is being used by a container'];
    if (cmd.includes('--max-used-space')) return [1, 'unknown flag: --max-used-space'];
    return [0, ''];
  });
  const got = await gc.clean(resolve(), new Plan(false));
  expect(got.images.map((r) => r.name)).toEqual(['agentlab/hub:test-1']);
  expect(calls.at(-1)).toContain('--keep-storage');
  expect(OUT.warnings).toEqual([]);
});

test('a build that would not fit is refused after cleaning; a dry run only warns', async () => {
  const cfg = resolve();
  const full = summarize(100 * G, { pool: 90 * G }, 1);
  spyOn(gc.host, 'budget').mockReturnValue(full);
  expect(gc.growth(cfg, ['agent'])).toBe(5e9);
  expect(gc.growth(cfg, ['gate'])).toBe(gc.cacheCap(cfg)); // none yet: the cache's cap
  expect(gc.growth(cfg, [])).toBe(0);
  const error = await gc.guard(cfg, new Plan(false), 'The update', 11 * G).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(util.Failed);
  expect((error as Error).message).toStartWith('The update refused: it needs about');
  expect(removals()[0]).toEqual(['docker', 'rmi', 'agentlab/hub:test-1']); // cleaned first
  await gc.guard(cfg, new Plan(true), 'The update', 11 * G);
  expect(OUT.warnings.at(-1)).toStartWith('The update refused');
  await gc.guard(cfg, new Plan(false), 'The update', G);
});

test("an update that builds nothing cleans nothing and is decided by the watcher's fresh measurement", async () => {
  const cfg = resolve();
  const own = spyOn(gc.host, 'budget').mockReturnValue(summarize(100 * G, { pool: 10 * G }, 1));
  const full = summarize(100 * G, { pool: 99 * G }, Date.now() / 1000);
  spyOn(gc.host, 'measured').mockReturnValue(full);
  const error = await gc.guard(cfg, new Plan(false), 'The update', 0, false).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(util.Failed); // the pool is at its block level in what the watcher saw
  expect(own).not.toHaveBeenCalled(); // du over every kept folder and Docker's accounting were not run again
  expect(removals()).toEqual([]); // nothing to make room for: nothing cleaned
});

test('a measurement older than STALE_S is taken again', async () => {
  const cfg = resolve();
  const own = spyOn(gc.host, 'budget').mockReturnValue(summarize(100 * G, { pool: 10 * G }, 1));
  spyOn(gc.host, 'measured').mockReturnValue(summarize(100 * G, { pool: 99 * G }, 1));
  await gc.guard(cfg, new Plan(false), 'The update', 0, false);
  expect(own).toHaveBeenCalledTimes(1);
});
