// Live memory, memory-pressure and disk-pressure facts the throttle admits against.
import { existsSync, readFileSync } from 'node:fs';
import type { Run } from '../../../../host/utils/run.ts';
import type { MemoryUse } from './scheduler.ts';
import { POOL_CGROUP } from './settings.ts';

const MiB = 2 ** 20;
const RESOLVE_EVERY_MS = 60_000;

const read = (path: string): string => readFileSync(path, 'utf8');

// [used, hard limit] in MB; page cache doesn't count as used.
export function usage(cgroup: string): MemoryUse {
  const stat = new Map(
    read(`${cgroup}/memory.stat`)
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(/\s+/) as [string, string]),
  );
  const used = Number(read(`${cgroup}/memory.current`)) - Number(stat.get('file') ?? 0);
  return [Math.floor(used / MiB), Math.floor(Number(read(`${cgroup}/memory.max`)) / MiB)];
}

export function poolMb(): MemoryUse {
  return usage(POOL_CGROUP);
}

// PSI "some" avg10, %.
export function pressure(kind: 'io' | 'memory'): number {
  const some = read(`/proc/pressure/${kind}`).split('\n')[0] ?? '';
  return Number(some.split('avg10=')[1]?.split(/\s+/)[0] ?? 0);
}

// Which agent's container is in which cgroup; docker is asked (slowly) only when a container appeared or was replaced.
export class Scopes {
  private scopes = new Map<string, string>();
  private resolvedAt = 0;
  private readonly run: Run;

  constructor(run: Run) {
    this.run = run;
  }

  async agentMb(agent: string, homes: ReadonlyMap<string, string>): Promise<MemoryUse | undefined> {
    const scope = (await this.current(homes)).get(agent);
    if (!scope) return undefined;
    try {
      return usage(scope);
    } catch {
      return undefined; // it stopped in between
    }
  }

  private async current(homes: ReadonlyMap<string, string>): Promise<Map<string, string>> {
    const changed =
      [...homes.keys()].some((a) => !this.scopes.has(a)) || [...this.scopes.values()].some((s) => !existsSync(s));
    if (changed && Date.now() - this.resolvedAt > RESOLVE_EVERY_MS) {
      this.scopes = await this.resolve(homes);
      this.resolvedAt = Date.now();
    }
    return this.scopes;
  }

  private async resolve(homes: ReadonlyMap<string, string>): Promise<Map<string, string>> {
    const ids = (await this.run(['docker', 'ps', '-q', '--no-trunc'])).out.split(/\s+/).filter(Boolean);
    if (!ids.length) return new Map();
    let containers: { Id: string; Mounts: { Source: string; Destination: string }[] }[];
    try {
      containers = JSON.parse((await this.run(['docker', 'inspect', ...ids])).out || '[]') as typeof containers;
    } catch {
      return new Map();
    }
    const byHome = new Map([...homes].map(([id, home]) => [home.replace(/\/+$/, ''), id]));
    const scopes = new Map<string, string>();
    for (const c of containers) {
      const home = c.Mounts.find((m) => m.Destination === '/home/agent')?.Source.replace(/\/+$/, '');
      const scope = `${POOL_CGROUP}/docker-${c.Id}.scope`;
      const agent = home === undefined ? undefined : byHome.get(home);
      if (agent && existsSync(scope)) scopes.set(agent, scope);
    }
    return scopes;
  }
}
