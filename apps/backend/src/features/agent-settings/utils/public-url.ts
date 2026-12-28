// Where people reach this agent's tools: through the edge on the agent's domain, or on host ports when published.
import { hostOfHeader } from '@agentlab/core/names';
import type { AgentEnv } from '@/core/utils/agent-env.ts';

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

// Whether app's plain http is switched off, so it is linked over HTTPS from any page.
export function httpsOnly(env: AgentEnv, app: App): boolean {
  return env.httpsOnly.split(',').includes(app);
}

// app's tailnet HTTPS origin, for a page opened at `name`, this machine's full or short tailnet name (any name when
// app takes https alone); else ''.
export function httpsOrigin(env: AgentEnv, app: App, name: string): string {
  const full = env.domain.toLowerCase();
  if (!httpsOnly(env, app) && ![full, full.split('.')[0]].includes(name.toLowerCase())) return '';
  const port = env.publishedHttps.split(',').find((pair) => pair.startsWith(`${app}=`));
  return port ? `https://${env.domain}:${port.slice(app.length + 1)}` : '';
}

// The address people reach app at (via the edge, or a published port); '' if unknown.
export function publicUrl(env: AgentEnv, app: App, host = '', proto = 'https'): string {
  const port = published(env, app);
  const name = hostOfHeader(host);
  const path = app === 'terminal' ? PATHS.terminal : '';
  if (port && (name || httpsOnly(env, app))) return (httpsOrigin(env, app, name) || `http://${name}:${port}`) + path;
  if (app === 'hub') return env.hubUrl;
  const domain = env.domain || host;
  if (!domain) return '';
  const where = env.domain
    ? `${env.scheme}://${env.domain}${env.agentsPort ? `:${env.agentsPort}` : ''}`
    : `${proto}://${domain}`;
  return `${where}${PATHS[app]}`;
}
