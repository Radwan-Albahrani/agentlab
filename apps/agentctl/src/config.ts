// cluster.toml on disk -> the resolved cluster (resolution itself is @agentlab/cluster's toml.ts); the companions'
// state file; helpers every command reads the cluster through.
import {
  CHAT_APPS,
  ConfigProblems,
  migrateToml,
  previousSubnets,
  publicCluster,
  resolveCluster,
  type Agent,
  type ClusterConfig,
  type ChannelsState,
  type CompanionState,
} from '@agentlab/cluster';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Failed, isObject, loadJson, run, stamp, warn, writeIfChanged } from './util.ts';

export type Cluster = ClusterConfig;
export type AgentCfg = Agent;
export type { Companion as CompanionCfg, ChatApp as CompanionApp } from '@agentlab/cluster';
export {
  companionApps,
  HOST_AGENT_ADDRESS,
  HOST_AGENT_ID,
  person,
  reserved,
  TINYAUTH_IMAGE,
  type HostAgentCfg,
  type HostAgentProject,
} from '@agentlab/cluster';

export const DEFAULT_PATH = process.env['AGENTLAB_CONFIG'] ?? '/etc/agentlab/cluster.toml';
export const COMPANION_APPS = CHAT_APPS; // the container gets its list as COMPANION_APPS
export const DEFAULT_DATA = '/srv/agentlab';

export function load(path: string = DEFAULT_PATH, rewrite = true): Cluster {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Failed(`${path} not found: copy cluster.example.toml there and edit it`);
    }
    throw error;
  }
  const migrated = migrateToml(text);
  if (migrated !== text && rewrite) {
    // an unattended update must not stop on a key a newer agentlab renamed: rewrite it, keep the old
    writeFileSync(`${path}.before-migrate`, text);
    writeFileSync(path, migrated);
    warn(`${path}: renamed keys to their current names (the old file is ${path}.before-migrate)`);
  }
  return loads(migrated, path);
}

export function ramBytes(): number {
  try {
    const line = readFileSync('/proc/meminfo', 'utf8')
      .split('\n')
      .find((l) => l.startsWith('MemTotal'));
    return Number(line?.split(/\s+/)[1] ?? 0) * 1024;
  } catch {
    return 0;
  }
}

function addresses(name: string): Set<string> {
  try {
    const [rc, out] = run(['getent', 'hosts', name], { check: false, timeout: 3 });
    return new Set(rc ? [] : out.split('\n').map((line) => line.split(/\s+/)[0] ?? ''));
  } catch {
    return new Set(); // a lookup that hangs is no answer
  }
}

// The first part of a MagicDNS name ('box' for box.tail1234.ts.net) when this machine resolves it to the same address.
export function tailnetShort(domain: string): string {
  const name = domain.toLowerCase();
  const short = name.split('.')[0] ?? '';
  if (!name.endsWith('.ts.net') || !short) return '';
  const full = addresses(name);
  return [...addresses(short)].some((ip) => ip && full.has(ip)) ? short : '';
}

export const host = { ramBytes, tailnetShort };

export function parseToml(text: string, where = 'cluster.toml'): Record<string, unknown> {
  try {
    const raw: unknown = Bun.TOML.parse(text);
    return isObject(raw) ? raw : {};
  } catch (error) {
    throw new Failed(`${where}: ${(error as Error).message}`);
  }
}

export function loads(text: string, where = 'cluster.toml'): Cluster {
  const raw = parseToml(text, where);
  const section = raw['cluster'];
  const given = isObject(section) && typeof section['data'] === 'string' ? section['data'] : '';
  const data = (given || DEFAULT_DATA).replace(/\/+$/, '');
  const previous = previousSubnets(loadJson(join(data, 'rendered', 'cluster.json')));
  return resolve(raw, previous, loadState(data), loadChannels(data));
}

export function resolve(
  raw: Record<string, unknown>,
  previous: Record<string, number> = {},
  state?: CompanionState,
  channels?: ChannelsState,
): Cluster {
  try {
    return resolveCluster(raw, {
      previous,
      ...(state ? { state } : {}),
      ...(channels ? { channels } : {}),
      ramBytes: () => host.ramBytes(),
      shortHost: (domain) => host.tailnetShort(domain),
      warn,
    });
  } catch (error) {
    if (error instanceof ConfigProblems) throw new Failed(error.message);
    throw error;
  }
}

export function stateFile(data: string): string {
  return join(data, 'state', 'companions.json');
}

// {companions: [...], seeded: [names]}; seeded remembers which cluster.toml entries were already taken over
export function loadState(data: string): CompanionState {
  let state = loadJson(stateFile(data));
  if (Array.isArray(state)) state = { companions: state };
  const s = isObject(state) ? state : {};
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
  return {
    companions: list(s['companions']).filter(isObject),
    seeded: list(s['seeded']).map(String),
  };
}

export function saveState(data: string, state: CompanionState): void {
  const path = stateFile(data);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeIfChanged(path, `${JSON.stringify(state, null, 1)}\n`, 0o600);
}

export function channelsFile(data: string): string {
  return join(data, 'state', 'channels.json');
}

// {channels: [...], moved: [{companion, legacy: {app: channel id}}]}
export function loadChannels(data: string): ChannelsState {
  const state = loadJson(channelsFile(data));
  const s = isObject(state) ? state : {};
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
  return { channels: list(s['channels']).filter(isObject), moved: list(s['moved']).filter(isObject) };
}

export function saveChannels(data: string, state: ChannelsState): void {
  const path = channelsFile(data);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeIfChanged(path, `${JSON.stringify(state, null, 1)}\n`, 0o600);
}

// Record the cluster.toml companions this apply takes over (call only when really applying)
export function persistSeeds(cfg: Cluster): void {
  if (!cfg.seed.length) return;
  const state = loadState(cfg.data);
  for (const c of cfg.companions) {
    if (cfg.seed.includes(c.name)) state.companions.push({ ...c, created_at: stamp(true) });
  }
  state.seeded = [...new Set([...state.seeded, ...cfg.seed])].sort();
  saveState(cfg.data, state);
}

export function toJson(cfg: Cluster): string {
  return `${JSON.stringify(publicCluster(cfg), null, 2)}\n`;
}

export function privateNetwork(cfg: Cluster): boolean {
  return cfg.auth.mode === 'cloudflare-access' && cfg.auth.cloudflare.network === 'private';
}

export function privateHttps(cfg: Cluster): boolean {
  return privateNetwork(cfg) && cfg.auth.cloudflare.https;
}

// One-person setup reached on published ports, not through tailscale serve or the edge's ingress
export function portsOnly(cfg: Cluster): boolean {
  return Boolean(cfg.hub.publish) && cfg.agents.length > 0 && cfg.agents.every((a) => 't3' in a.publish);
}

export function agent(cfg: Cluster, agentId: string): AgentCfg {
  const found = cfg.agents.find((a) => a.id === agentId);
  if (!found) throw new Failed(`no agent '${agentId}' in the config (agentctl agent list)`);
  return found;
}

export function agentIp(a: AgentCfg): string {
  return a.subnet.replace('.0/24', '.2');
}

export function gateway(subnet: string): string {
  return subnet.replace('.0/24', '.1');
}
