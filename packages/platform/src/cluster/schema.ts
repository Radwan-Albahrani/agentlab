// cluster.json: the resolved cluster.toml agentctl writes, the only config the gate, hub, edge, host and agents read.
import { z } from 'zod';
import { BUILD_MAX_FILE } from '@agentlab/core/build-rules';
import { BuildShareSchema } from '@agentlab/core/builds';
import { accountProblem, CHAT_APPS } from '@agentlab/core/chat-apps';
import { CHANNEL_ID } from '@agentlab/core/names';
import { isPrivateAddress } from '@agentlab/platform/utils/address';

export const AUTH_MODES = ['cloudflare-access', 'tailscale', 'netbird', 'tinyauth', 'none'] as const;
export const INGRESSES = ['cloudflared', 'tailscale', 'netbird', 'public', 'loopback'] as const;

export const Agent = z.object({
  id: z.string(),
  owner: z.string(),
  memory: z.string(),
  cpus: z.union([z.number(), z.literal('auto')]), // 'auto': no cap of its own
  upstream: z.string(),
  hostname: z.string(),
  image: z.string(), // '' = the cluster's agent image
  publish: z.record(z.string(), z.number().int()), // tool -> host port (one-person setups)
  path: z.string(), // the agent's folder on the host: use it everywhere
  storage_unit: z.string(),
  subnet: z.string(),
  pair_host: z.string(), // '' = app pairing unavailable
  color: z.string(),
  gpu: z.boolean().optional(), // true: the host's NVIDIA GPU (its device nodes and driver libraries)
  t3_connect: z.union([z.boolean(), z.literal('publish')]).optional(), // this agent's own, over [t3] connect
  tailscale_http: z.boolean().optional(), // this agent's own, over [auth.tailscale] http
  address_set: z.boolean().optional(), // the host agent's alone: [host_agent] address says where it listens
});
export type Agent = z.infer<typeof Agent>;

export const Companion = z.object({
  name: z.string(),
  display_name: z.string(),
  agent: z.string(),
});
export type Companion = z.infer<typeof Companion>;

// A chat-app connection of a person's channels service and the companions attached to it (contracts/channels Channel,
// which the service checks again): <data>/state/channels.json is its source of truth.
export const ChannelAttach = z.object({
  companion: z.string(),
  name: z.string(),
  default: z.boolean(),
  triggers: z.array(z.string()),
  access: z.array(z.string()),
  hooks: z.string().nullable(),
  // the companion keys this channel by its app and sees its ids unqualified, as everything it stored keys them
  bare_ids: z.boolean(),
});
export type ChannelAttach = z.infer<typeof ChannelAttach>;

export const ClusterChannel = z
  .object({
    id: z.string().regex(CHANNEL_ID),
    app: z.enum(CHAT_APPS),
    owner: z.string(), // the person (person() of an agent owner)
    label: z.string(),
    attach: z.array(ChannelAttach),
  })
  .superRefine((c, ctx) => {
    const why = accountProblem(c.app, c.attach);
    if (why) ctx.addIssue({ code: 'custom', path: ['attach'], message: why });
  });
export type ClusterChannel = z.infer<typeof ClusterChannel>;

export const Auth = z.object({
  mode: z.enum(AUTH_MODES),
  ingress: z.enum(INGRESSES),
  admins: z.array(z.string()),
  // an admin may open the terminal, files and chats of agents they don't own (off: they see status only)
  admin_open_agents: z.boolean().default(false),
  allow_domains: z.array(z.string()),
  cloudflare: z.object({
    team: z.string(),
    audience: z.string(),
    network: z.enum(['private', 'public', '']), // '' unless mode is cloudflare-access
    require_warp: z.boolean(),
    https: z.boolean(),
  }),
  tinyauth: z.object({ domain: z.string() }),
  // [auth.tailscale] https: every published port also has a tailnet HTTPS address (`tailscale serve`); absent: off
  // http false: published ports are https only, unless an agent's own tailscale_http says otherwise
  tailscale: z.object({ https: z.boolean(), https_offset: z.number().int(), http: z.boolean().optional() }).optional(),
  // NetBird: who a request is comes from the management API (peer address -> user); no secret here, the token is a file
  netbird: z
    .object({
      management_url: z.string(),
      address: z.string(), // this machine's NetBird address: the edge's ports bind to it
      port: z.number().int(), // the edge's port for `domain` (the hub is on hub_port), plain http over the tunnel
      interface: z.string(),
      users_group: z.string(), // peers in this group may sign in without an agent; '' only the people listed
      admins_group: z.string(), // peers in this group are admins
      users: z.record(z.string(), z.string()), // person's email -> pinned NetBird user id
    })
    .default({
      management_url: 'https://api.netbird.io',
      address: '',
      port: 80,
      interface: 'wt0',
      users_group: '',
      admins_group: '',
      users: {},
    }),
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
  // [wsl] disk_type: a fixed distro disk is never compacted, so no cleanup asks for it
  wsl_disk_type: z.enum(['dynamic', 'fixed']).default('dynamic'),
  auth: Auth,
  hub_domain: z.string(),
  publish_address: z.string(),
  hub: z.object({
    publish: z.number().int(),
    // the host port the T3 desktop's custom frontend is served on (beside the hub's); 0: not served
    t3_frontend_port: z.number().int().default(0),
    // the tailnet HTTPS port the frontend is given (and, with published ports, the one agentctl serves it on); 0: none
    t3_frontend_https_port: z.number().int().default(0),
    // Cloudflare's private network: the desktop's frontend and the hub on two private addresses over plain http (WARP)
    t3_frontend_warp: z.boolean().default(false),
    // on only because t3_frontend_https_port was set (the way before t3_frontend_warp): doctor says to switch
    t3_frontend_warp_legacy: z.boolean().default(false),
    // the T3 version it is built for when the owner's desktop app is not on the agents' ('' follows the agents)
    t3_frontend_version: z.string().default(''),
    extra_stacks: z.array(z.string()),
    extra_secrets: z.object({ folder: z.string(), map: z.string(), label: z.string() }),
  }),
  coolify_domain: z.string(),
  // where GitHub and Linear webhooks arrive (the gate's hook mode); '' keeps them off
  hooks_domain: z.string().default(''),
  // the published port's requests pass the gate too (its published mode); off keeps the apps trusting the bind address
  publish_via_gate: z.boolean().default(false),
  // the edge writes Traefik's access log (no cookies or auth headers) to <data>/logs/edge/access.log
  access_log: z.boolean().default(false),
  pair_domain: z.string(),
  // the machine's short tailnet name ('box' for box.tail1234.ts.net), set in cluster.toml or found by agentctl; '' none
  short_host: z.string().default(''),
  short_host_set: z.boolean().default(false), // set in cluster.toml rather than found
  agents: z.array(Agent),
  defaults: z.object({ memory: z.string(), cpus: z.union([z.number(), z.literal('auto')]) }),
  storage: z.object({
    mode: z.enum(['shared', 'per-person']),
    budget: z.string().default('100G'), // everything agentlab writes, together (@agentlab/core/storage)
    pool_size: z.string(),
    pool_image: z.string(),
    person_size: z.string(),
    host_reserve: z.string(),
    filesystem: z.enum(['btrfs', 'ext4']),
  }),
  limits: z.object({
    total_memory: z.string(),
    host_reserve: z.string(),
    // each agentlab service's own memory ceiling (a guard against a runaway, never a reservation)
    service_memory: z.string().default('2g'),
    // each agent container's cap on processes and threads together (a fork bomb stops there); 0: no cap of ours
    agent_pids: z.number().int().min(0).default(16384),
    // the memory one job in an agent may use before the memory guard ends it: a size, 'auto' or '0' (no cap)
    job_memory: z.string().default('auto'),
    // agentlab.slice's CPUWeight (the host's slices have 100), and the CPUs its quota keeps off it for the host
    agents_cpu_weight: z.number().int().default(20),
    host_cpu_reserve: z.string().default('auto'),
    throttle: z.object({
      agent_gb: z.number(),
      pool_gb: z.number(),
      io_psi_max: z.number(),
      cpu_psi_max: z.number().default(80),
    }),
  }),
  android: z.object({ enabled: z.boolean(), system_image: z.string() }),
  // agents' Chrome draws on this Windows PC's graphics card (WSL); off unless an admin allows it
  gpu: z.object({ enabled: z.boolean() }).default({ enabled: false }),
  // [t3] connect: what agents may use T3 Connect (T3's cloud relay) for. 'publish' (the default): only to send agent
  // activity to its owner's phone, tunnel shut; true: remote access too, which skips the gate; false: neither
  t3: z.object({ connect: z.union([z.boolean(), z.literal('publish')]) }).default({ connect: 'publish' }),
  // shared builds: who finds whose (@agentlab/core/build-rules); max_size '' is the storage budget's part for them
  builds: z
    .object({
      share: BuildShareSchema,
      max_size: z.string(),
      max_file: z.string(),
      // build runs (@agentlab/core/build-runs): off in an older cluster.json, on once agentctl wrote it
      runs: z.boolean().default(false),
      run_max_memory: z.string().default('16g'),
      run_cpus: z.number().default(0), // 0: half the host's
      runs_at_once: z.number().int().default(2),
      run_tools: z.array(z.string()).default(['gradle']),
    })
    .default({
      share: 'person',
      max_size: '',
      max_file: BUILD_MAX_FILE,
      runs: false,
      run_max_memory: '16g',
      run_cpus: 0,
      runs_at_once: 2,
      run_tools: ['gradle'],
    }),
  // recipient: an age public key each night's set is encrypted to; '' (or absent in an older cluster.json) none
  backups: z.object({
    enabled: z.boolean(),
    keep_days: z.number().int(),
    time: z.string(),
    recipient: z.string().default(''),
  }),
  // the out-of-band watchdog's log (a Windows host's freeze watchdog), whose firings the watcher reports; '' none
  alerts: z.object({ watchdog_log: z.string() }).default({ watchdog_log: '' }),
  companions: z.array(Companion),
  // the people's chat-app channels: a companion's chat apps are the channels it is attached to
  channels: z.array(ClusterChannel).default([]),
  companion_policy: z.object({ self_service: z.boolean(), max_per_agent: z.number().int() }),
  updates: z.object({
    agentlab: z.enum(['off', 'daily']),
    time: z.string(),
    branch: z.string(),
    agent_tools_hours: z.number(),
    wait_hours: z.number(),
    on_busy: z.enum(['defer', 'resume']),
    // "host-agent": fetch a private GitHub checkout with the host agent's own GitHub sign-in
    git_auth: z.enum(['none', 'host-agent']).default('none'),
    // "off": no dependency upgrades are tried (the host's `deps-upgrade` job is not scheduled)
    deps: z.enum(['daily', 'off']).default('daily'),
    // an allowed-signers file: `agentctl update` takes only a commit with an SSH signature by one of its keys ('' : any commit)
    signers_file: z.string().default(''),
  }),
  // published port -> the tailnet HTTPS port it is served on now (what agentctl set up, not what was asked for)
  https_served: z.record(z.string(), z.number().int()).optional(),
  // the published ports whose plain http is switched off (from the settings; see httpsOnly for what is so now)
  http_off: z.array(z.number().int()).optional(),
  // the host agent, when it is on (HostAgentJson); its folder holds its home
  host_agent: z.looseObject({ id: z.string(), folder: z.string().optional() }).optional(),
});
export type ClusterJson = z.infer<typeof ClusterJson>;

type Addressed = Pick<ClusterJson, 'domain' | 'short_host' | 'hub_domain' | 'hub' | 'auth' | 'https_served'>;

// Whether a host name is this machine's on the tailnet, full or short: the only names HTTPS links may replace.
export function ownName(c: Pick<ClusterJson, 'domain' | 'short_host'>, host: string): boolean {
  const name = host.toLowerCase();
  const full = c.domain.toLowerCase();
  return name === full || name === (c.short_host || full.split('.')[0]);
}

// Whether a published port takes https alone now: its plain http is switched off and HTTPS serves it. A port HTTPS
// does not serve keeps plain http, so switching it off never leaves it unreachable.
export function httpsOnly(c: Pick<ClusterJson, 'https_served' | 'http_off'>, port: number): boolean {
  return Boolean(c.http_off?.includes(port)) && c.https_served?.[String(port)] !== undefined;
}

export const isLoopback = (address: string): boolean => address === '::1' || address.startsWith('127.');

// Where a published port listens: publish_address, or loopback alone (behind `tailscale serve`) when https only.
export function listenAddress(
  c: Pick<ClusterJson, 'publish_address' | 'https_served' | 'http_off'>,
  port: number,
): string {
  return httpsOnly(c, port) && !isLoopback(c.publish_address) ? '127.0.0.1' : c.publish_address;
}

// Where the page opened at `host` should reach a published port: https on the full name when it is served there, and
// on every page when the port takes https alone.
export function publishedOrigin(
  c: Pick<ClusterJson, 'domain' | 'short_host' | 'https_served' | 'http_off'>,
  host: string,
  port: number,
): string {
  const https = c.https_served?.[String(port)];
  return https && (httpsOnly(c, port) || ownName(c, host)) ? `https://${c.domain}:${https}` : `http://${host}:${port}`;
}

// The tailnet HTTPS port `tailscale serve` is to give each published port (published port -> HTTPS port): the hub's is
// [auth] hub_port, the T3 frontend's t3_frontend_https_port, every other one the port plus [auth.tailscale] https_offset.
export function tailnetHttpsPorts(
  c: Pick<ClusterJson, 'auth' | 'hub' | 'agents'>,
  hostAgentPort = 0,
): Map<number, number> {
  const out = new Map<number, number>();
  if (!c.auth.tailscale?.https || !c.hub.publish) return out;
  const offset = c.auth.tailscale.https_offset;
  out.set(c.hub.publish, c.auth.hub_port);
  if (c.hub.t3_frontend_port) out.set(c.hub.t3_frontend_port, c.hub.t3_frontend_https_port);
  for (const a of c.agents) for (const port of Object.values(a.publish)) out.set(port, port + offset);
  if (hostAgentPort) out.set(hostAgentPort, hostAgentPort + offset);
  return out;
}

// The host for a plain-http link: the short tailnet name in place of the machine's full one, any other host as it is.
export function shortened(c: Pick<ClusterJson, 'domain' | 'short_host'>, host: string): string {
  const name = host.toLowerCase();
  if (!c.short_host || !name) return host;
  const full = name === c.domain.toLowerCase() || (name.startsWith(`${c.short_host}.`) && name.endsWith('.ts.net'));
  return full ? c.short_host : host;
}

// Tailscale and NetBird serve the agents on `domain` and the hub on hub_port of the same name, behind the edge.
export function sharedName(c: Pick<ClusterJson, 'auth'>): boolean {
  return c.auth.ingress === 'tailscale' || c.auth.ingress === 'netbird';
}

// NetBird has no certificates: the edge speaks plain http over the WireGuard tunnel, which encrypts it end to end.
export function edgeScheme(c: Pick<ClusterJson, 'auth'>): 'http' | 'https' {
  return c.auth.ingress === 'netbird' ? 'http' : 'https';
}

// The port people reach the agents' tools on, when it is not the scheme's own ('' otherwise): NetBird's edge port.
export function agentsPort(c: Pick<ClusterJson, 'auth'>): string {
  return c.auth.ingress === 'netbird' && c.auth.netbird.port !== 80 ? String(c.auth.netbird.port) : '';
}

// host[:port] people reach the agents' tools on.
export function agentsAddress(c: Pick<ClusterJson, 'domain' | 'auth'>): string {
  const port = agentsPort(c);
  return port ? `${c.domain}:${port}` : c.domain;
}

// Where people open the agents' tools (chats, files, the browser view).
export function agentsUrl(c: Pick<ClusterJson, 'domain' | 'auth'>): string {
  return `${edgeScheme(c)}://${agentsAddress(c)}`;
}

// host[:port] people reach the hub on: its own name, or on Tailscale and NetBird the shared name on hub_port.
function hubAddress(c: Addressed): string {
  if (sharedName(c) && c.hub_domain === c.domain) return `${c.hub_domain}:${c.auth.hub_port}`;
  return c.hub_domain;
}

// The hub's address (on the short name when it is on a published port) and the same on the full name; HTTPS stays
// on the full name, which its certificate names.
export function hubUrls(c: Addressed): { url: string; full: string } {
  const https = c.hub.publish ? c.https_served?.[String(c.hub.publish)] : undefined;
  if (https) return { url: `https://${c.domain}:${https}`, full: `https://${c.domain}:${https}` };
  if (!c.hub.publish) {
    const url = `${edgeScheme(c)}://${hubAddress(c)}`;
    return { url, full: url };
  }
  return { url: `http://${c.short_host || c.domain}:${c.hub.publish}`, full: `http://${c.domain}:${c.hub.publish}` };
}

// One person's setup reached on published ports, not through tailscale serve or the edge's ingress.
export function portsOnly(c: Pick<ClusterJson, 'hub' | 'agents'>): boolean {
  return Boolean(c.hub.publish) && c.agents.length > 0 && c.agents.every((a) => 't3' in a.publish);
}

// The edge's fixed address on the edge network, below its .128/25 pool: cloudflared reaches the cluster's names there.
export const EDGE_IP = '10.207.0.2';
// The edge's second fixed address, on a network of its own that only the edge and cloudflared join (inside the cluster's
// 10.207.0.0/16, so agents never open a connection to it): the hub over WARP. The T3 desktop's frontend and the hub both own
// `/` and `/assets`, so each is reached on an address of its own, told apart by the Host header.
export const HUB_WARP_IP = '10.207.253.2';

// Cloudflare's private network: nothing is published, devices on the Cloudflare One client reach the names through the tunnel.
export function isPrivateNetwork(c: Pick<ClusterJson, 'auth'>): boolean {
  return c.auth.mode === 'cloudflare-access' && c.auth.cloudflare.network === 'private';
}

// How the T3 desktop reaches its frontend, from the same settings that decide how the hub is reached: never a route the
// hub lacks, never one with less in front of it. `published`: the hub's own published-port exposure (tailnet or LAN, no
// gate); `serve`: that port again, given tailnet HTTPS by `tailscale serve` (private to the tailnet, never Funnel);
// `edge`: Tailscale or NetBird ingress, through the edge and the gate exactly as the hub (Tailscale: the desktop's
// requests carry the tailnet identity `tailscale serve` adds; NetBird: the peer's address is the identity);
// `warp`: Cloudflare's private network, plain http on port 80 to the edge's address, which the Cloudflare One client
// encrypts and Access signs people in on, handing the gate its token on every request without cookies (port 80 is the one
// port where Access does that without Gateway TLS decryption); `off`: not served. Public Cloudflare and
// tinyauth names are public hosts behind a sign-in that needs cookies: the desktop loads only private addresses and
// sends none, so those modes get no route.
export type T3FrontendRoute = 'off' | 'published' | 'serve' | 'edge' | 'warp';

export interface T3FrontendAccess {
  route: T3FrontendRoute;
  url: string; // what the desktop is given ('' none)
  note: string; // what a person should know about it ('' nothing)
}

type FrontendSettings = Pick<ClusterJson, 'domain' | 'hub' | 'auth' | 'agents' | 'https_served'>;

export function t3FrontendAccess(c: FrontendSettings): T3FrontendAccess {
  const { t3_frontend_port: port, t3_frontend_https_port: https, publish } = c.hub;
  if (!port) return { route: 'off', url: '', note: '' };
  const needPort = {
    route: 'off',
    url: '',
    note: 'Set [hub] t3_frontend_https_port: the port it is served on.',
  } as const;
  if (isPrivateNetwork(c)) {
    if (!c.hub.t3_frontend_warp) {
      return {
        route: 'off',
        url: '',
        note: "Set [hub] t3_frontend_warp = true to serve it over Cloudflare's private network (WARP).",
      };
    }
    if (!c.auth.cloudflare.https) {
      return {
        route: 'off',
        url: '',
        note:
          "Over Cloudflare's private network the T3 desktop's frontend needs [auth.cloudflare] https = true. " +
          'Without it, use Tailscale or NetBird ingress or published ports.',
      };
    }
    return { route: 'warp', url: `http://${EDGE_IP}`, note: '' };
  }
  if (sharedName(c) && !portsOnly(c)) {
    if (!https) return needPort;
    if (c.auth.ingress !== 'netbird')
      return { route: 'edge', url: `${edgeScheme(c)}://${c.domain}:${https}`, note: '' };
    // the desktop refuses a *.netbird.cloud name but takes a private address, so it is given the machine's NetBird IP
    const address = c.auth.netbird.address;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(address) && isPrivateAddress(address)) {
      return { route: 'edge', url: `http://${address}:${https}`, note: '' };
    }
    return {
      route: 'off',
      url: '',
      note: "Set [auth.netbird] address to this machine's NetBird IP: the T3 desktop app loads only private addresses, not a NetBird name.",
    };
  }
  if (!publish) {
    const note =
      c.auth.mode === 'none'
        ? 'Publish the hub ([hub] publish) to serve it: the T3 desktop app loads only private addresses.'
        : 'The T3 desktop app loads only private addresses (a private IP, a tailnet or .lan name) and sends no cookies, ' +
          "so a public name behind a sign-in (Cloudflare's public network, tinyauth) can't serve it. Use Tailscale or " +
          'NetBird ingress, Cloudflare private network (WARP) or published ports.';
    return { route: 'off', url: '', note };
  }
  // `tailscale serve` is Tailscale's: with NetBird the published port is the route. With [auth.tailscale] https it is
  // https only once served.
  const served = !c.auth.tailscale?.https || c.https_served?.[String(port)] === https;
  if (https && served && c.auth.mode !== 'netbird')
    return { route: 'serve', url: `https://${c.domain}:${https}`, note: '' };
  return { route: 'published', url: `http://${c.domain}:${port}`, note: '' };
}

// Where the T3 desktop app is pointed to use agentlab's frontend: the machine's full name (the desktop is on the tailnet,
// not this machine); '' when it is not served.
export const t3FrontendUrl = (c: FrontendSettings): string => t3FrontendAccess(c).url;

// The hub the frontend's frames load: its own name, except over WARP, where frames can't send the HTTPS sign-in's cookie
// and the desktop's resolver often can't resolve a private name: the hub's private address on port 80, signed in by
// Access's token on every request.
export const t3FrontendHub = (c: Addressed & FrontendSettings): string =>
  t3FrontendAccess(c).route === 'warp' ? `http://${HUB_WARP_IP}` : hubUrls(c).full;

// The agent a companion belongs to, by the companion's name; undefined for no such companion.
export function companionAgent(cluster: ClusterJson, name: string): string | undefined {
  return cluster.companions.find((c) => c.name === name)?.agent;
}
