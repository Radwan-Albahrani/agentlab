// cluster.json as the hub reads it: agents, companions and their apps, links to agents, sizes.
import { ADAPTERS, isChatApp, shortened, type ChatApp, type ClusterJson } from '@agentlab/cluster';
import { KEYS_DIR } from '@agentlab/contracts/accounts';
import type { ChatAppInfo } from '@agentlab/contracts/hub';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ACCOUNTS_PORT = 8790;
export const ACCOUNTS = { claude: 'Claude', codex: 'Codex', github: 'GitHub' } as const;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

export type Agent = ClusterJson['agents'][number];

export function agents(c: ClusterJson): Map<string, Agent> {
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
  };
  const out = { ...c, agents: [...c.agents, listed] };
  HOST_AGENTS.set(out, id);
  return out;
}

// The host agent runs on the host, not in a container stack, so it has no containers to be up.
export function isHostAgent(c: ClusterJson, agentId: string): boolean {
  return HOST_AGENTS.get(c) === agentId;
}

export function ids(c: ClusterJson): string[] {
  return c.agents.filter((a) => a.id).map((a) => a.id);
}

export function owner(c: ClusterJson, agentId: string): string {
  return (agents(c).get(agentId)?.owner ?? '').toLowerCase();
}

// {owner email: [their agent ids]}, in cluster.json's order
export function owners(c: ClusterJson): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const a of c.agents) {
    const email = a.owner.toLowerCase();
    out.set(email, [...(out.get(email) ?? []), a.id]);
  }
  return out;
}

// {companion name: agent id}
export function companions(c: ClusterJson): Map<string, string> {
  return new Map(c.companions.filter((x) => x.name).map((x) => [x.name, x.agent]));
}

// The chat apps of the channels a companion is attached to, its default channels' first (its home until the owner picks
// one).
export function apps(c: ClusterJson, name: string): ChatApp[] {
  const attached = c.channels.flatMap((ch) =>
    ch.attach.filter((a) => a.companion === name).map((a) => ({ app: ch.app, default: a.default })),
  );
  const ordered = [...attached.filter((a) => a.default), ...attached.filter((a) => !a.default)];
  return [...new Set(ordered.map((a) => a.app))].filter(isChatApp);
}

// The chat apps as the web app names and draws them: the registry's public facts, without id rules, secrets or setup.
export function chatApps(): { apps: ChatAppInfo[] } {
  return {
    apps: ADAPTERS.map(({ id, name, icon, words, markup, pairing, byNumber, workspace, requestsChannel }) => ({
      id,
      name,
      icon,
      words: { ...words },
      markup,
      pairing,
      byNumber,
      workspace,
      requestsChannel,
    })),
  };
}

export function app(c: ClusterJson, name: string): ChatApp {
  return apps(c, name)[0] ?? 'slack';
}

export { displayName } from '@agentlab/cluster';

// Tests point agentsDir at <folder>/<id>; otherwise each agent's own path, under the storage root the hub mounts whole.
export function agentDir(c: ClusterJson, agentsDir: string, agentId: string): string {
  if (agentsDir) return join(agentsDir, agentId);
  return agents(c).get(agentId)?.path || join('/nonexistent', agentId);
}

export function accountsUrl(c: ClusterJson, agentUrl: string, agentId: string): string {
  if (agentUrl) return agentUrl.replaceAll('{id}', agentId);
  const upstream = agents(c).get(agentId)?.upstream || `http://agent-${agentId}`;
  return `${upstream}:${ACCOUNTS_PORT}`;
}

// The key the hub calls an agent's Accounts app with (agentctl's); '' when it has none yet.
export function accountsKey(secrets: string, agentId: string): string {
  if (!/^[\w-]+$/.test(agentId)) return '';
  try {
    return readFileSync(join(secrets, KEYS_DIR, `${agentId}.key`), 'utf8').trim();
  } catch {
    return '';
  }
}

// The request's host (from its Host header), for published-port links; anything odd reads as ''.
export function requestHost(raw = ''): string {
  if (raw.includes(']')) return '';
  const host = raw.trim().toLowerCase();
  const colon = host.lastIndexOf(':');
  const name = colon < 0 ? host : host.slice(0, colon);
  return HOSTNAME.test(name) ? name : '';
}

function quote(text: string, safe: string): string {
  return encodeURIComponent(text).replace(/%2F/g, safe.includes('/') ? '/' : '%2F');
}

// Opens `path` (on the cluster domain) as the agent, through the gate's view switch.
export function link(c: ClusterJson, agentId: string, path = '/'): string {
  return `https://${c.domain}/_agentlab/view/${quote(agentId, '')}?next=${quote(path, '/')}`;
}

export interface Links {
  chat: string;
  t3Tools: string; // T3's Settings → Tools: its MCP servers and their sign-ins
  accounts: string;
  terminal: string;
  files: string;
  browser: string;
}

export function links(c: ClusterJson, agentId: string, host: string): Links {
  const out: Links = {
    chat: link(c, agentId, '/'),
    t3Tools: link(c, agentId, '/settings/tools'),
    accounts: link(c, agentId, '/_agentlab/accounts/'),
    terminal: link(c, agentId, '/_agentlab/terminal/'),
    files: link(c, agentId, '/_agentlab/files/'),
    browser: link(c, agentId, '/_agentlab/accounts/browser'),
  };
  const ports = agents(c).get(agentId)?.publish ?? {};
  if (host) {
    const direct = {
      chat: ['t3', '/'],
      t3Tools: ['t3', '/settings/tools'],
      terminal: ['terminal', '/_agentlab/terminal/'],
      files: ['files', '/_agentlab/files/'],
      browser: ['browser', '/vnc.html?autoconnect=1&resize=remote'],
    } as const;
    const name = shortened(c, host);
    for (const [key, [tool, path]] of Object.entries(direct) as [keyof typeof direct, readonly [string, string]][]) {
      const port = ports[tool];
      if (port !== undefined) out[key] = `http://${name}:${port}${path}`;
    }
    if (Object.keys(ports).length) out.accounts = `/agents/${quote(agentId, '')}/accounts`;
  }
  return out;
}

// Does an agent or the hub publish ports on the network (which skip the gate)?
export function anyPublished(c: ClusterJson): boolean {
  return c.agents.some((a) => Object.keys(a.publish).length > 0) || Boolean(c.hub.publish);
}

// The one person a setup with published ports is for, else '' (agentctl enforces one person then).
export function fixedOwner(c: ClusterJson): string {
  const people = [...new Set(c.agents.map((a) => a.owner).filter(Boolean))].sort();
  return anyPublished(c) && people.length === 1 ? (people[0] ?? '') : '';
}

// '96g' / '512m' / '1t' -> MB; undefined when unreadable.
export function sizeMb(text: unknown): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?\s*$/.exec(
    (typeof text === 'string' || typeof text === 'number' ? String(text) : '').toLowerCase(),
  );
  if (!m) return undefined;
  const unit: Record<string, number> = { k: 1 / 1024, '': 1 / 2 ** 20, m: 1, g: 1024, t: 2 ** 20 };
  return Math.trunc(Number(m[1]) * (unit[m[2] ?? ''] ?? 0));
}

// Memory for all agents together (agentlab.slice MemoryMax).
export function poolMb(c: ClusterJson): number {
  return sizeMb(c.limits.total_memory) ?? 0;
}
