// What the agent's end reads about its own surroundings: which repository the command runs in, how much memory this
// agent's cgroup has left, and how much a process and its children use.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { parseStat, type ProcStat } from '@/core/utils/proc-stat.ts';
import { MB, roomOf } from './utils/throttle-run.ts';

interface Proc {
  // Where the command runs.
  readonly project: (cwd: string) => Effect.Effect<Project>;
  // Memory left under this agent's own limit (file cache counts as free); as good as unlimited when unknown.
  readonly ownRoomMb: (cgroup: string) => Effect.Effect<number>;
  // A process and everything under it: resident memory, and processor time so far (of ended children too).
  readonly tree: (root: number, proc?: string) => Effect.Effect<Tree>;
}

export interface Project {
  label: string; // the checkout's folder name, a worktree's own (outside one, the folder itself)
  learns: string; // the repository and the folder inside it, the same from every worktree
  root: string; // the checkout's folder
}

export interface Tree {
  rssMb: number;
  cpuSeconds: number;
}

const TICKS_PER_SECOND = 100; // the kernel's USER_HZ

export class ThrottleProcService extends Context.Service<ThrottleProcService, Proc>()(
  'agentlab/throttle/ThrottleProcService',
) {
  static make(): Proc {
    // a worktree's `.git` is a file naming its folder in the main checkout's git folder
    const repositoryOf = (checkout: string): string => {
      try {
        const pointer = /^gitdir: (.+)$/m.exec(readFileSync(join(checkout, '.git'), 'utf8'))?.[1] ?? '';
        const gitDir = resolve(checkout, pointer);
        const common = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
        return basename(common) === '.git' ? basename(dirname(common)) : basename(common, '.git');
      } catch {
        return basename(checkout); // a main checkout (`.git` is a folder), or a submodule
      }
    };
    return {
      project: (cwd) =>
        Effect.sync(() => {
          for (let d = cwd; d !== '/' && d !== dirname(d); d = dirname(d)) {
            if (!existsSync(join(d, '.git'))) continue;
            return { label: basename(d), learns: join(repositoryOf(d), relative(d, cwd)), root: d };
          }
          return { label: basename(cwd), learns: basename(cwd), root: cwd };
        }),
      ownRoomMb: (cgroup) =>
        Effect.sync(() => {
          try {
            return roomOf(
              readFileSync(join(cgroup, 'memory.max'), 'utf8'),
              readFileSync(join(cgroup, 'memory.current'), 'utf8'),
              readFileSync(join(cgroup, 'memory.stat'), 'utf8'),
            );
          } catch {
            return 1e6;
          }
        }),
      tree: (root, proc = '/proc') =>
        Effect.sync(() => {
          const children = new Map<number, number[]>();
          const stats = new Map<number, ProcStat>();
          for (const name of readdirSync(proc)) {
            if (!/^\d+$/.test(name)) continue;
            try {
              const stat = parseStat(readFileSync(join(proc, name, 'stat'), 'utf8'));
              children.set(stat.parent, [...(children.get(stat.parent) ?? []), Number(name)]);
              stats.set(Number(name), stat);
            } catch {
              continue; // gone meanwhile
            }
          }
          let rss = 0;
          let ticks = 0;
          const todo = [root];
          for (let pid = todo.pop(); pid !== undefined; pid = todo.pop()) {
            const stat = stats.get(pid);
            rss += (stat?.rssPages ?? 0) * 4096;
            ticks += (stat?.cpu ?? 0) + (stat?.reapedCpu ?? 0);
            todo.push(...(children.get(pid) ?? []));
          }
          return { rssMb: Math.floor(rss / MB), cpuSeconds: ticks / TICKS_PER_SECOND };
        }),
    };
  }

  static readonly layer: Layer.Layer<ThrottleProcService> = Layer.sync(ThrottleProcService, () =>
    ThrottleProcService.of(ThrottleProcService.make()),
  );
}
