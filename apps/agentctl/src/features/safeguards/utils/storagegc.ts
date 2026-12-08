// agentlab's Docker never grows past its caps: after every build and deploy (and on `agentctl storage clean`) its
// images nothing uses go (outside the pool only the current and previous stay) with its unused volumes, and the build
// cache is pruned to its share of the pool; before a build or an update the budget (the pool and the WSL disk) is
// measured after that clean and the work refused when it would not fit. What goes is decided in
// @agentlab/platform/storage/docker, which the host's janitor runs too.
import { publicCluster } from '@agentlab/platform/cluster';
import { type Budget, caps, gb, refusal, STALE_S } from '@agentlab/core/storage';
import {
  BUILT_DANGLING,
  dockerBytes,
  gcPlan,
  pruneCache,
  prunedBytes,
  type GcPlan,
  type Removal,
  type SystemDf,
} from '@agentlab/platform/storage/docker';
import { buildCache, dockerDf, measure, placesOf } from '@agentlab/platform/storage/measure';
import type { Cluster } from '../../../utils/config.ts';
import { disks } from '../../storage/index.ts';
import { images } from '../../stacks/index.ts';
import { clock, Failed, type Plan, run, say, sizeBytes, warn } from '../../../utils/util.ts';
import * as wslhost from '../../../wslhost.ts';

// What the GC reads from the host; tests replace these.
export const host = {
  df: (): SystemDf | null => dockerDf(),
  budget: (cfg: Cluster): Budget => measure(placesOf(publicCluster(cfg))),
  measured: (cfg: Cluster): Budget | null => disks.budget(cfg), // what the host's watcher measured last
  cache: (cfg: Cluster, df: SystemDf) => buildCache(publicCluster(cfg), df),
};

export interface Cleaned {
  images: Removal[];
  volumes: Removal[];
  build_cache: number; // bytes the prune freed
  freed: number; // bytes in all, about (on a dry run: what it would free)
}

export function cacheCap(cfg: Cluster): number {
  return caps(sizeBytes(cfg.storage.budget || '100G'))['build-cache'];
}

// The IDs of the untagged images agentlab built.
function builtDangling(): Set<string> {
  const ids = new Set<string>();
  for (const cmd of BUILT_DANGLING) {
    const [rc, out] = run(cmd, { check: false });
    if (rc === 0) for (const id of out.split('\n')) if (id.trim()) ids.add(id.trim());
  }
  return ids;
}

async function removeEach(
  plan: Plan,
  kind: string,
  items: Removal[],
  cmd: (name: string) => string[],
): Promise<Removal[]> {
  const done: Removal[] = [];
  for (const r of items) {
    const argv = cmd(r.name);
    const what = `remove the unused ${kind} ${r.name} (${gb(r.bytes)})`;
    if (plan.dry) {
      await plan.do(what, argv);
      done.push(r);
      continue;
    }
    const [rc, out] = (await plan.do(what, null, () => run(argv, { check: false }))) as [number, string];
    if (rc === 0) done.push(r);
    else say(`  ${kind} ${r.name} stays: ${out.trim().split('\n').at(-1) ?? ''}`); // taken into use meanwhile
  }
  return done;
}

async function pruneCacheToCap(plan: Plan, p: GcPlan, builder: string): Promise<number> {
  const what = `prune the build cache to its cap of ${gb(p.cacheCap)} (${gb(p.cacheOver)} past it)`;
  if (plan.dry) {
    await plan.do(what, pruneCache(p.cacheCap, false, builder));
    return p.cacheOver;
  }
  const freed = await plan.do(what, null, () => {
    let [rc, out] = run(pruneCache(p.cacheCap, false, builder), { check: false });
    if (rc && out.includes('unknown flag')) [rc, out] = run(pruneCache(p.cacheCap, true, builder), { check: false });
    if (rc) {
      warn(`the build cache was not pruned: ${out.trim().split('\n').at(-1) ?? `exit ${rc}`}`);
      return 0;
    }
    return prunedBytes(out) || p.cacheOver;
  });
  return typeof freed === 'number' ? freed : 0;
}

// agentlab's unused images and volumes removed, the build cache pruned to its cap; never anything else on the host.
export async function clean(cfg: Cluster, plan: Plan): Promise<Cleaned> {
  const df = host.df();
  if (!df) {
    warn('docker system df did not answer: Docker was not cleaned');
    return { images: [], volumes: [], build_cache: 0, freed: 0 };
  }
  const cached = host.cache(cfg, df);
  const p = gcPlan(df, cacheCap(cfg), builtDangling(), cached.bytes);
  const gone = await removeEach(plan, 'image', p.images, (name) => ['docker', 'rmi', name]);
  const volumes = await removeEach(plan, 'volume', p.volumes, (name) => ['docker', 'volume', 'rm', name]);
  const cache = p.cacheOver ? await pruneCacheToCap(plan, p, cached.builder) : 0;
  const freed = [...gone, ...volumes].reduce((n, r) => n + r.bytes, cache);
  if (gone.length || volumes.length || cache) say(`  Docker: ${plan.dry ? 'would free' : 'freed'} about ${gb(freed)}`);
  else say(`  Docker: nothing of agentlab's to clean (build cache within its ${gb(p.cacheCap)})`);
  if (!plan.dry && wslhost.requestCompaction(cfg, freed, 'Docker clean')) {
    say(`  the WSL disk is compacted at ${cfg.wsl.compact_time}, so Windows gets the space back`);
  }
  return { images: gone, volumes, build_cache: cache, freed };
}

// What building `names` adds, about: the images they replace (a new one is about as big), else the build cache's cap.
export function growth(cfg: Cluster, names: readonly images.ImageName[]): number {
  if (!names.length) return 0;
  // an image that holds only its runtime is replaced by a new one under :runtime; before its first one, the :latest it
  // came from (code inside) is about as big
  const refs = new Set(names.flatMap((n) => [images.ref(cfg, n), `agentlab/${n}:latest`]));
  const rows = (host.df()?.Images ?? []).filter((i) => refs.has(`${i.Repository}:${i.Tag}`));
  return rows.reduce((n, i) => n + dockerBytes(i.UniqueSize), 0) || cacheCap(cfg);
}

// The budget as the host's watcher measured it, while fresh enough to decide a build on (STALE_S); null otherwise.
function measured(cfg: Cluster, at = clock.now()): Budget | null {
  const got = host.measured(cfg);
  return got && at - got.at <= STALE_S ? got : null;
}

// Clean first (unless `cleanFirst` is false: nothing is to be built, so there is nothing to make room for), then
// refuse `what` (a Failed, exit 1) when the budget is at its block level or `adding` bytes would not fit; a dry run
// only warns. Measuring takes du over every folder kept in the pool and Docker's accounting, tens of seconds on a busy
// host: the watcher's last measurement decides unless the clean freed something it did not see yet.
export async function guard(cfg: Cluster, plan: Plan, what: string, adding = 0, cleanFirst = true): Promise<void> {
  const freed = cleanFirst ? (await clean(cfg, plan)).freed : 0;
  const why = refusal((freed ? null : measured(cfg)) ?? host.budget(cfg), what, adding);
  if (!why) return;
  if (plan.dry) warn(why);
  else throw new Failed(why);
}
