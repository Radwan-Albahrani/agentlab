// What the throttle admits against: memory and pressure as the kernel words them (facts.service.ts reads the files).
import type { MemoryUse } from './scheduler.ts';

const MiB = 2 ** 20;

// [used, hard limit] in MB from a cgroup's memory.stat, memory.current and memory.max; page cache doesn't count as used.
export function usageOf(stat: string, current: string, max: string): MemoryUse {
  const rows = new Map(
    stat
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(/\s+/) as [string, string]),
  );
  const used = Number(current) - Number(rows.get('file') ?? 0);
  return [Math.floor(used / MiB), Math.floor(Number(max) / MiB)];
}

export interface CpuSample {
  at: number; // epoch ms
  usec: number; // a cgroup's cpu.stat usage_usec then
}

export const cpuUsec = (stat: string): number => Number(/^usage_usec (\d+)$/m.exec(stat)?.[1] ?? 0);

// The cores kept busy over the last `windowMs`, from samples oldest first; drops the ones no longer needed. undefined
// until there are two.
export function coresOver(samples: CpuSample[], windowMs: number): number | undefined {
  const last = samples.at(-1);
  if (!last) return undefined;
  while (samples.length > 2 && last.at - (samples[1]?.at ?? last.at) >= windowMs) samples.shift();
  const [first] = samples;
  if (!first || last.at <= first.at) return undefined;
  return Math.max(0, last.usec - first.usec) / 1000 / (last.at - first.at);
}

// PSI "some" avg10, %, from /proc/pressure/<kind>.
export function pressureOf(text: string): number {
  const some = text.split('\n')[0] ?? '';
  return Number(some.split('avg10=')[1]?.split(/\s+/)[0] ?? 0);
}

// The docker.scope cgroup folder a container of the pool runs in.
export const scopeOf = (pool: string, containerId: string): string => `${pool}/docker-${containerId}.scope`;
