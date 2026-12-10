// Where people reach this agent's tools: through the edge on the agent's domain, or on host ports when published.
import { HOST_NAME } from '@agentlab/core/names';
import type { AgentEnv } from '@/entry/accounts/env.ts';

const PATHS = {
  t3: '',
  accounts: '/_agentlab/accounts',
  browser: '/_agentlab/browser',
  terminal: '/_agentlab/terminal',
} as const;

export type App = keyof typeof PATHS | 'hub';

// The host port app is published on, or ''.
export function published(env: AgentEnv, app: App): string {
  let port = '';
  if (app === 'hub') port = env.publishedHub;
  else {
    for (const pair of env.published.split(',').filter(Boolean)) {
      const [k = '', v = ''] = pair.split('=', 2);
      if (k.trim() === app) port = v.trim();
    }
  }
  return /^\d+$/.test(port) ? port : '';
}

// The bare host name of a Host header ('box:7102' -> 'box'); '' for anything else, IPv6 included.
export function hostname(host: string): string {
  const trimmed = host.trim().toLowerCase();
  const cut = trimmed.lastIndexOf(':');
  const name = cut === -1 ? trimmed : trimmed.slice(0, cut);
  return HOST_NAME.test(name) ? name : '';
}

// The address people reach app at (via the edge, or a published port); '' if unknown.
export function publicUrl(env: AgentEnv, app: App, host = '', proto = 'https'): string {
  const port = published(env, app);
  const name = hostname(host);
  if (port && name) return `http://${name}:${port}${app === 'terminal' ? PATHS.terminal : ''}`;
  if (app === 'hub') return env.hubDomain ? `https://${env.hubDomain}` : '';
  const domain = env.domain || host;
  if (!domain) return '';
  return `${env.domain ? 'https' : proto}://${domain}${PATHS[app]}`;
}
