// Each way the agent can reach this computer: what it needs installed, how to get it, and how to open it.
import { networkInterfaces } from 'node:os';
import type { LocalSystem, LocalWay } from '@agentlab/core/local-rules';
import type { Config } from '../../utils/config.ts';
import { run, which } from '../../utils/proc.ts';
import { openChild } from './child.ts';
import type { Opened } from './types.ts';

export interface Install {
  command: string; // the program
  also: string[]; // where its installer puts it off PATH
  how: Record<LocalSystem, string>; // how to install it, as one command or one sentence
  page: string;
}

export const INSTALLS: Record<Exclude<LocalWay, 'network'>, Install> = {
  tailscale: {
    command: 'tailscale',
    also: [
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      String.raw`C:\Program Files\Tailscale\tailscale.exe`,
    ],
    how: {
      mac: 'brew install --cask tailscale   (or Tailscale from the App Store), then open it once',
      windows: 'winget install tailscale.tailscale',
      linux: 'curl -fsSL https://tailscale.com/install.sh | sh',
    },
    page: 'https://tailscale.com/download',
  },
  ngrok: {
    command: 'ngrok',
    also: [],
    how: {
      mac: 'brew install ngrok',
      windows: 'winget install ngrok.ngrok',
      linux: 'sudo snap install ngrok   (or the download from ngrok.com/download)',
    },
    page: 'https://ngrok.com/download',
  },
  cloudflare: {
    command: 'cloudflared',
    also: [String.raw`C:\Program Files (x86)\cloudflared\cloudflared.exe`],
    how: {
      mac: 'brew install cloudflared',
      windows: 'winget install Cloudflare.cloudflared',
      linux: 'the package for your system from github.com/cloudflare/cloudflared/releases',
    },
    page: 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/',
  },
};

export const programOf = (way: Exclude<LocalWay, 'network'>): string | undefined =>
  which(INSTALLS[way].command, INSTALLS[way].also);

// --- Tailscale ---

export interface TailscaleState {
  running: boolean; // signed in and connected
  dns: string; // this computer's name on the tailnet, without the trailing dot
}

export async function tailscaleState(program: string): Promise<TailscaleState> {
  const r = await run(program, ['status', '--json']);
  try {
    const s = JSON.parse(r.out) as { BackendState?: string; Self?: { DNSName?: string } };
    return { running: s.BackendState === 'Running', dns: (s.Self?.DNSName ?? '').replace(/\.$/, '') };
  } catch {
    return { running: false, dns: '' };
  }
}

export const TAILSCALE_LOGIN = /https:\/\/login\.tailscale\.com\/\S+/;

function tailscaleError(line: string): string | undefined {
  if (/access denied|operator/i.test(line)) {
    return 'Tailscale needs you as its operator first: run  sudo tailscale set --operator=$USER  and try again';
  }
  if (/funnel.*not (enabled|available)|enable funnel/i.test(line))
    return 'Funnel is not turned on for your tailnet yet';
  return /error|failed/i.test(line) ? line.trim() : undefined;
}

export function openTailscale(
  program: string,
  port: number,
  approve: (url: string) => void,
  said?: (line: string) => void,
  timeoutMs?: number,
): Promise<Opened> {
  return openChild(
    program,
    ['funnel', String(port)],
    {},
    {
      ready: (line) => {
        const url = TAILSCALE_LOGIN.exec(line)?.[0];
        if (url) approve(url);
        const at = /^\s*(https:\/\/[^\s/]+\.ts\.net)\/?\s*$/.exec(line)?.[1];
        return at ? `${at}/mcp` : undefined;
      },
      error: tailscaleError,
      ...(said ? { said } : {}),
    },
    timeoutMs,
  );
}

// --- ngrok: its free dev domain, which stays the same for the account ---

export function ngrokLine(line: string): { address?: string; error?: string } {
  let entry: { msg?: string; url?: string; err?: string; lvl?: string };
  try {
    entry = JSON.parse(line) as typeof entry;
  } catch {
    return /ERR_NGROK|authentication failed/i.test(line) ? { error: line.trim() } : {};
  }
  if (entry.msg === 'started tunnel' && entry.url?.startsWith('https://')) return { address: `${entry.url}/mcp` };
  if (entry.err && entry.err !== '<nil>') {
    return { error: /authtoken|authentication/i.test(entry.err) ? 'ngrok turned the authtoken down' : entry.err };
  }
  return {};
}

export function openNgrok(program: string, c: Config, said?: (line: string) => void): Promise<Opened> {
  return openChild(
    program,
    ['http', String(c.port), '--log', 'stdout', '--log-format', 'json', '--inspect=false'],
    { NGROK_AUTHTOKEN: c.ngrok?.authtoken ?? '' },
    { ready: (l) => ngrokLine(l).address, error: (l) => ngrokLine(l).error, ...(said ? { said } : {}) },
  );
}

// --- Cloudflare Tunnel: the hostname the person gave it in Cloudflare's dashboard ---

export function openCloudflare(program: string, c: Config, said?: (line: string) => void): Promise<Opened> {
  const host = (c.cloudflare?.hostname ?? '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return openChild(
    program,
    ['tunnel', '--no-autoupdate', 'run'],
    { TUNNEL_TOKEN: c.cloudflare?.token ?? '' },
    {
      ready: (line) => (/Registered tunnel connection/i.test(line) ? `https://${host}/mcp` : undefined),
      error: (line) =>
        /Unauthorized|invalid token|Provided Tunnel token is not valid/i.test(line)
          ? 'Cloudflare turned the tunnel token down'
          : line.includes(' ERR ')
            ? line.replace(/^.*? ERR /, '').trim()
            : undefined,
      ...(said ? { said } : {}),
    },
  );
}

// --- Same private network ---

const PRIVATE = [/^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];
// a container's or a VM's own network, never the one people reach
const VIRTUAL = /^(docker|br-|veth|virbr|vmnet|vboxnet|vEthernet|cni|flannel|podman|lxc)/i;

export function lanAddress(nets = networkInterfaces()): string | undefined {
  const found: { name: string; address: string }[] = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const n of list ?? []) {
      if (n.family === 'IPv4' && !n.internal && PRIVATE.some((p) => p.test(n.address))) {
        found.push({ name, address: n.address });
      }
    }
  }
  const rank = (a: { name: string; address: string }) =>
    (VIRTUAL.test(a.name) ? 10 : 0) + (a.address.startsWith('192.168.') ? 0 : a.address.startsWith('100.') ? 2 : 1);
  return found.toSorted((a, b) => rank(a) - rank(b))[0]?.address;
}
