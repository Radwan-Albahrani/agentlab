// Deals work to shards by weight, heaviest first, each to the shard with the least so far: every item lands in exactly
// one shard, new ones too, and the heavy ones are spread out, never side by side. The browser suite's tests
// (e2e-shard.ts) and the lint's folders are dealt this way. Usage:
//   bun scripts/ci/deal.ts <n> <me> [--times <file>] <path...>   prints shard me's paths
//   bun scripts/ci/deal.ts measure <path...>                     prints each path's lint time, as a times file
// A path's weight: with a times file (main's, from `measure`), its lint time less the fastest path's (the start every
// oxlint run pays once, whatever it lints), and the median for a path not measured; without one, its TypeScript files.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// How long a shard's items take on `workers` workers that each take the next item when free, when the longest come
// last (the browser suite runs in its projects' order, not by length): on one worker, their total.
export function wallTime(weights: number[], workers: number): number {
  const free = Array.from({ length: workers }, () => 0);
  for (const w of weights.toSorted((a, b) => a - b)) {
    const next = free.indexOf(Math.min(...free));
    free[next] = (free[next] ?? 0) + w;
  }
  return Math.max(...free);
}

// Shards of `items`, by `weight` (undefined: not known, weighed as the known ones' median, or `guess` if none is), each
// item to the shard whose wall time it raises the least (on one worker: the shard with the least so far).
export function byWeight(
  items: string[],
  weight: (item: string) => number | undefined,
  n: number,
  guess = 1,
  workers = 1,
): string[][] {
  const known = items
    .map(weight)
    .filter((w) => w !== undefined)
    .toSorted((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)] ?? guess;
  const weighed = items.map((item) => ({ item, w: weight(item) ?? median }));
  weighed.sort((a, b) => b.w - a.w || a.item.localeCompare(b.item));
  const shards = Array.from({ length: n }, () => ({ w: 0, weights: [] as number[], items: [] as string[] }));
  const after = (s: (typeof shards)[number], w: number) => wallTime([...s.weights, w], workers);
  for (const { item, w } of weighed) {
    const best = shards.reduce((a, b) => {
      const by = after(b, w) - after(a, w);
      return by < 0 || (by === 0 && b.w < a.w) ? b : a;
    });
    best.w += w;
    best.weights.push(w);
    best.items.push(item);
  }
  return shards.map((s) => s.items);
}

export interface Times {
  version: 1;
  ms: Record<string, number>; // a path (no trailing slash) -> its lint's own time
}

const bare = (path: string) => path.replace(/\/+$/, '');

// The lint weights from main's measured times: each path's time less the fastest's.
export function lintWeights(times: Times): (path: string) => number | undefined {
  const start = Math.min(...Object.values(times.ms));
  return (path) => {
    const ms = times.ms[bare(path)];
    return ms === undefined ? undefined : Math.max(ms - start, 1);
  };
}

function tsFiles(path: string): number {
  if (!statSync(path).isDirectory()) return /\.tsx?$/.test(path) ? 1 : 0;
  return readdirSync(path, { withFileTypes: true })
    .filter((e) => e.name !== 'node_modules')
    .reduce((sum, e) => sum + tsFiles(join(path, e.name)), 0);
}

// oxlint's own time, from its "Finished in 3.3s" or "Finished in 894ms" line.
export function finishedIn(output: string): number | undefined {
  const m = /Finished in ([\d.]+)(ms|s)\b/.exec(output);
  if (!m) return undefined;
  return Math.round(Number(m[1]) * (m[2] === 's' ? 1000 : 1));
}

function measure(paths: string[]): Times {
  const ms: Record<string, number> = {};
  for (const path of paths) {
    const ran = Bun.spawnSync(['./node_modules/.bin/oxlint', '--disable-nested-config', '--type-aware', path], {
      stderr: 'pipe',
    });
    const took = finishedIn(`${ran.stdout.toString()}\n${ran.stderr.toString()}`);
    if (took === undefined) throw new Error(`oxlint on ${path} said no time:\n${ran.stderr.toString()}`);
    ms[bare(path)] = took;
  }
  return { version: 1, ms };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === 'measure') {
    console.log(JSON.stringify(measure(args.slice(1)), null, 1));
  } else {
    const [n = '1', me = '1', ...rest] = args;
    const at = rest.indexOf('--times');
    const file = at >= 0 ? (rest[at + 1] ?? '') : '';
    const paths = at >= 0 ? rest.filter((_, i) => i !== at && i !== at + 1) : rest;
    const times = file && existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Times) : undefined;
    const weight = times && Object.keys(times.ms).length ? lintWeights(times) : tsFiles;
    for (const path of byWeight(paths, weight, Number(n))[Number(me) - 1] ?? []) console.log(path);
  }
}
