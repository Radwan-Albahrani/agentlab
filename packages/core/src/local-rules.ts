// agentlab-local (apps/local) and the hub's "Connect your computer" sheet show the same levels, ways and wording, and
// hand the connector over through one link: they live here once, without Zod, so the web app can use them too.

export const LOCAL_REPO = 'Radwan-Albahrani/agentlab';
export const LOCAL_BIN = 'agentlab-local';
// a release of the CLI is tagged local-v<version>; its assets are the binaries, the install scripts and SHA256SUMS
export const LOCAL_TAG_PREFIX = 'local-v';

export const LOCAL_SYSTEMS = ['mac', 'windows', 'linux'] as const;
export type LocalSystem = (typeof LOCAL_SYSTEMS)[number];
export const SYSTEM_NAMES: Record<LocalSystem, string> = { mac: 'macOS', windows: 'Windows', linux: 'Linux' };

export const LOCAL_LEVELS = ['files', 'terminal'] as const;
export type LocalLevel = (typeof LOCAL_LEVELS)[number];

export interface LevelWords {
  title: string;
  detail: string;
}

export const LEVELS: Record<LocalLevel, LevelWords> = {
  files: { title: 'Files only', detail: 'Only the folders you name' },
  terminal: { title: 'Files and terminal', detail: 'Runs commands as you' },
};

// What the terminal level means, said wherever it can be chosen.
export const TERMINAL_WARNING = {
  title: 'It acts as you',
  detail: 'What you can do, the agent can',
  more: 'Its folder and command limits don’t hold back the terminal, and a web page or issue it reads could steer it.',
} as const;

export const LOCAL_WAYS = ['tailscale', 'ngrok', 'cloudflare', 'network'] as const;
export type LocalWay = (typeof LOCAL_WAYS)[number];

export interface WayWords {
  title: string;
  detail: string; // what it costs, and whether the address stays
}

export const WAYS: Record<LocalWay, WayWords> = {
  tailscale: { title: 'Tailscale Funnel', detail: 'Free · a fixed address' },
  ngrok: { title: 'ngrok', detail: 'Free tier · a fixed address' },
  cloudflare: { title: 'Cloudflare Tunnel', detail: 'Free · on your own domain' },
  network: { title: 'Same private network', detail: 'Free · a LAN or VPN' },
};

// Where the hub's connector names come from; the CLI suggests one from the computer's name.
export const CONNECTOR_NAME = /^[a-z][a-z0-9-]{1,30}$/;

export function connectorName(host: string): string {
  const name = host
    .toLowerCase()
    .replace(/\..*$/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-+$/, '')
    .slice(0, 31)
    .replace(/-+$/, '');
  return CONNECTOR_NAME.test(name) ? name : 'my-computer';
}

const RAW = `https://raw.githubusercontent.com/${LOCAL_REPO}/main/apps/local`;
export const INSTALL_SH = `${RAW}/install.sh`;
export const INSTALL_PS1 = `${RAW}/install.ps1`;

// What the install command carries from the hub, short: this agent's page there (`hub.example.com/agents/sara`), with
// no https:// and only characters no shell treats specially.
export function hubArgument(origin: string, agent: string): string {
  return `${origin}/agents/${encodeURIComponent(agent)}`.replace(/^https:\/\//i, '').replace(/[^\w.:/%-]/g, '');
}

// The sign-ins page that argument names, where the CLI's link opens the add-connector form; '' for anything else.
export function hubPage(argument: string): string {
  const given = argument.trim().replace(/#.*$/, '').replace(/\/+$/, '');
  if (!given) return '';
  try {
    const url = new URL(/^https?:\/\//i.test(given) ? given : `https://${given}`);
    if (!/^\/agents\/[^/]+(\/accounts)?$/.test(url.pathname)) return '';
    return `${url.origin}${url.pathname.replace(/\/accounts$/, '')}/accounts`;
  } catch {
    return '';
  }
}

// The one command that installs the CLI and starts its setup, with the hub's argument after it.
export function installCommand(system: LocalSystem, hub = ''): string {
  const arg = hub.replace(/[^\w.:/%-]/g, '');
  if (system === 'windows') {
    return arg ? `& ([scriptblock]::Create((irm ${INSTALL_PS1}))) ${arg}` : `irm ${INSTALL_PS1} | iex`;
  }
  return arg ? `curl -fsSL ${INSTALL_SH} | sh -s ${arg}` : `curl -fsSL ${INSTALL_SH} | sh`;
}

// What the CLI's link hands the add-connector form. It rides in the URL's fragment only, which the browser never sends
// to a server; the hub reads it once and removes it.
export interface ConnectorLink {
  name: string;
  url: string;
  token: string;
}

export function connectorLink(hub: string, c: ConnectorLink): string {
  const fragment = new URLSearchParams({ connect: '1', name: c.name, url: c.url, token: c.token });
  return `${hub.replace(/#.*$/, '')}#${fragment.toString()}`;
}

// The connector a page's fragment carries, or undefined when it carries none.
export function readConnectorLink(hash: string): ConnectorLink | undefined {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  if (p.get('connect') !== '1') return undefined;
  const url = p.get('url') ?? '';
  if (!/^https?:\/\//i.test(url)) return undefined;
  return { name: p.get('name') ?? '', url, token: p.get('token') ?? '' };
}
