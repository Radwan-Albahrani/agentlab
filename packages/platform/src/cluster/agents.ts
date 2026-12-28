// The agents and companions cluster.json lists, and who owns them: one reader for the hub's pages, the host and the
// agents' cards.
import { emailKey } from '@agentlab/core/person-rules';
import type { T3Allowed } from '@agentlab/core/t3-connect-rules';
import type { Agent, ClusterJson } from './schema.ts';

// The ids of the agents an owner has, by their address in any case.
export function agentsOf(c: Pick<ClusterJson, 'agents'>, email: string): string[] {
  const owner = emailKey(email);
  return c.agents.filter((a) => emailKey(a.owner) === owner).map((a) => a.id);
}

// What this agent may use T3 Connect for: its own [[agents]] t3_connect, else [t3] connect.
export function t3ConnectFor(c: Pick<ClusterJson, 't3'>, a: Pick<Agent, 't3_connect'>): T3Allowed {
  return a.t3_connect ?? c.t3.connect;
}

type HttpCluster = Pick<ClusterJson, 'auth' | 'hub' | 'agents' | 'https_served'>;

// The published ports a plain http setting decides, with what each is: an agent's own, or without an id everyone's
// (the hub, the T3 desktop page and each agent with no setting of its own).
export function httpPorts(c: HttpCluster, id: string): [name: string, port: number][] {
  const out: [string, number][] = [];
  if (!id) {
    if (c.hub.publish) out.push(['the hub', c.hub.publish]);
    if (c.hub.publish && c.hub.t3_frontend_port) out.push(['the T3 desktop page', c.hub.t3_frontend_port]);
  }
  for (const a of c.agents) {
    if (a.address_set || (id ? a.id !== id : a.tailscale_http !== undefined)) continue;
    for (const [tool, port] of Object.entries(a.publish)) out.push([`${a.id}’s ${tool}`, port]);
  }
  return out;
}

// Why plain http can't be switched to this now ('' when it can): switching it off waits until HTTPS serves every port
// it closes, so nobody is locked out.
export function httpRefusal(c: HttpCluster, id: string, to: 'on' | 'off' | 'default'): string {
  if (to === 'on' || (to === 'default' && c.auth.tailscale?.http !== false)) return '';
  const unserved = httpPorts(c, id)
    .filter(([, port]) => c.https_served?.[String(port)] === undefined)
    .map(([name]) => name);
  return unserved.length
    ? `HTTPS isn’t serving ${unserved.join(', ')} yet, so turning plain http off would lock you out.`
    : '';
}

export function agents(c: Pick<ClusterJson, 'agents'>): Map<string, Agent> {
  return new Map(c.agents.filter((a) => a.id).map((a) => [a.id, a]));
}

const HOST_AGENTS = new WeakMap<ClusterJson, string>(); // a cluster read with a host agent -> its id

// The cluster with cluster.json's host_agent (on the host, the first admin's, so only admins see it) listed as one of
// the agents; `raw` is cluster.json as written (the shared schema keeps only the container agents).
export function withHostAgent(c: ClusterJson, raw: unknown): ClusterJson {
  const host = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)['host_agent'] : undefined;
  if (!host || typeof host !== 'object') return c;
  const h = host as Record<string, unknown>;
  const id = typeof h['id'] === 'string' ? h['id'] : '';
  if (!id || c.agents.some((a) => a.id === id)) return c;
  const publish: Record<string, number> = {};
  const given = h['publish'];
  if (given && typeof given === 'object') {
    for (const [tool, port] of Object.entries(given)) if (Number.isInteger(port)) publish[tool] = port as number;
  }
  const listed: Agent = {
    id,
    owner: typeof h['owner'] === 'string' ? h['owner'] : '',
    memory: '',
    cpus: 0,
    upstream: typeof h['upstream'] === 'string' ? h['upstream'] : '',
    hostname: '',
    image: '',
    publish,
    path: '',
    storage_unit: '',
    subnet: '',
    pair_host: '',
    color: '',
    t3_connect: h['t3_connect'] === 'publish' ? 'publish' : false, // never [t3] connect's
    ...(typeof h['tailscale_http'] === 'boolean' ? { tailscale_http: h['tailscale_http'] } : {}),
    ...(h['address_set'] === true ? { address_set: true } : {}),
  };
  const out = { ...c, agents: [...c.agents, listed] };
  HOST_AGENTS.set(out, id);
  return out;
}

// The host agent runs on the host, not in a container stack, so it has no containers to be up.
export function isHostAgent(c: ClusterJson, agentId: string): boolean {
  return HOST_AGENTS.get(c) === agentId;
}

export function agentIds(c: Pick<ClusterJson, 'agents'>): string[] {
  return c.agents.filter((a) => a.id).map((a) => a.id);
}

export function ownerOf(c: Pick<ClusterJson, 'agents'>, agentId: string): string {
  return (agents(c).get(agentId)?.owner ?? '').toLowerCase();
}

// {owner email: [their agent ids]}, in cluster.json's order
export function owners(c: Pick<ClusterJson, 'agents'>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const a of c.agents) {
    const email = a.owner.toLowerCase();
    out.set(email, [...(out.get(email) ?? []), a.id]);
  }
  return out;
}

// {companion name: agent id}
export function companions(c: Pick<ClusterJson, 'companions'>): Map<string, string> {
  return new Map(c.companions.filter((x) => x.name).map((x) => [x.name, x.agent]));
}
