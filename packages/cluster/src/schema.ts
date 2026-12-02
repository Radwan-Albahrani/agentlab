// cluster.json: the resolved cluster.toml agentctl writes, the only config the gate, hub, edge, host and agents read.
import { z } from 'zod';
import { CHAT_APPS } from './names.ts';

export const AUTH_MODES = ['cloudflare-access', 'tailscale', 'tinyauth', 'none'] as const;
export const INGRESSES = ['cloudflared', 'tailscale', 'public', 'loopback'] as const;

export const Agent = z.object({
  id: z.string(),
  owner: z.string(),
  memory: z.string(),
  cpus: z.number(),
  upstream: z.string(),
  hostname: z.string(),
  image: z.string(), // '' = the cluster's agent image
  publish: z.record(z.string(), z.number().int()), // tool -> host port (one-person setups)
  path: z.string(), // the agent's folder on the host: use it everywhere
  storage_unit: z.string(),
  subnet: z.string(),
  pair_host: z.string(), // '' = app pairing unavailable
  color: z.string(),
});
export type Agent = z.infer<typeof Agent>;

export const Companion = z.object({
  name: z.string(),
  display_name: z.string(),
  agent: z.string(),
  apps: z.array(z.enum(CHAT_APPS)), // its home app first
});
export type Companion = z.infer<typeof Companion>;

export const Auth = z.object({
  mode: z.enum(AUTH_MODES),
  ingress: z.enum(INGRESSES),
  admins: z.array(z.string()),
  allow_domains: z.array(z.string()),
  cloudflare: z.object({
    team: z.string(),
    audience: z.string(),
    network: z.enum(['private', 'public', '']), // '' unless mode is cloudflare-access
    require_warp: z.boolean(),
    https: z.boolean(),
  }),
  tinyauth: z.object({ domain: z.string() }),
  hub_port: z.number().int(),
});
export type Auth = z.infer<typeof Auth>;

export const ClusterJson = z.object({
  name: z.string(),
  domain: z.string(),
  timezone: z.string(),
  data: z.string(),
  deploy: z.enum(['coolify', 'compose']),
  isolation: z.enum(['sysbox', 'unconfined']),
  wsl_autostart: z.boolean(),
  auth: Auth,
  hub_domain: z.string(),
  publish_address: z.string(),
  hub: z.object({
    publish: z.number().int(),
    extra_stacks: z.array(z.string()),
    extra_secrets: z.object({ folder: z.string(), map: z.string(), label: z.string() }),
  }),
  coolify_domain: z.string(),
  pair_domain: z.string(),
  agents: z.array(Agent),
  defaults: z.object({ memory: z.string(), cpus: z.number() }),
  storage: z.object({
    mode: z.enum(['shared', 'per-person']),
    pool_size: z.string(),
    pool_image: z.string(),
    person_size: z.string(),
    host_reserve: z.string(),
    filesystem: z.enum(['btrfs', 'ext4']),
  }),
  limits: z.object({
    total_memory: z.string(),
    host_reserve: z.string(),
    throttle: z.object({ agent_gb: z.number(), pool_gb: z.number(), io_psi_max: z.number() }),
  }),
  android: z.object({ enabled: z.boolean(), system_image: z.string() }),
  backups: z.object({ enabled: z.boolean(), keep_days: z.number().int(), time: z.string() }),
  companions: z.array(Companion),
  companion_policy: z.object({ self_service: z.boolean(), max_per_agent: z.number().int() }),
  updates: z.object({
    agentlab: z.enum(['off', 'daily']),
    time: z.string(),
    branch: z.string(),
    agent_tools_hours: z.number(),
    wait_hours: z.number(),
    on_busy: z.enum(['defer', 'resume']),
  }),
});
export type ClusterJson = z.infer<typeof ClusterJson>;

// The agent a companion belongs to, by the companion's name; undefined for no such companion.
export function companionAgent(cluster: ClusterJson, name: string): string | undefined {
  return cluster.companions.find((c) => c.name === name)?.agent;
}
