// "Open T3" lands signed in. GET /api/agents/<id>/t3?to=<path> is a navigation that ends on that path of the agent's
// T3 web app: its owner's browser is paired on the way when T3 doesn't know it yet (a one-time pairing credential,
// redeemed here or at the gate, so it never reaches the browser or a URL), and anyone else is sent there plainly. Only
// whoever serves a page on T3's own host can set T3's cookie: the hub beside a published T3 port (cookies ignore
// ports), else the gate on the cluster domain (/_agentlab/t3/<id>).
import { signIn, T3_PORT, type Browser } from '@agentlab/t3/auth';
import { urlQuote } from '@agentlab/platform/utils/quote';
import { Effect } from 'effect';
import { agents, isHostAgent, link } from './cluster.ts';
import { mine } from './ctx.ts';
import { route } from './routes.ts';
import type { View } from './screens/common.ts';

// for the route table's checks: an agent the viewer may see (its owner, or an admin)
export const OPEN_T3 = route('GET', '/api/agents/([\\w-]+)/t3', 'profile.{0}', () => null);

const PATH = /^\/(?![/\\])[\w\-.~%/!$&'()*+,;=:@?]*$/; // a path on T3, never another host

export function t3Path(raw: string): string {
  return PATH.test(raw) ? raw : '/';
}

export interface Opened {
  location: string;
  cookies: string[]; // T3's session cookie, when this browser was paired now
}

export function t3Base(v: View, agentId: string): string {
  if (v.hub.env.t3Url) return v.hub.env.t3Url.replaceAll('{id}', agentId);
  return `${agents(v.ctx.cluster).get(agentId)?.upstream || `http://agent-${agentId}`}:${T3_PORT}`;
}

// A one-time credential for one browser, from the agent's own T3 (through its Accounts app).
async function mint(v: View, agentId: string): Promise<string> {
  const made = await v.hub.agents.post(agentId, 'pair', { kind: 'browser', label: 'Browser', host: v.ctx.host });
  if (!made.available) throw new Error(made.reason);
  return made.token;
}

export async function openT3(v: View, agentId: string, to: string, browser: Browser): Promise<Opened> {
  const c = v.ctx.cluster;
  const path = t3Path(to);
  const port = agents(c).get(agentId)?.publish['t3'];
  const published = port !== undefined && v.ctx.host !== '';
  // the host the hub was opened at, exactly: the cookie set here is that host's
  const plain = published ? `http://${v.ctx.host}:${port}${path}` : link(c, agentId, path);
  // admins into others' agents are never paired; the host agent's T3 takes no container's calls
  if (!mine(v.ctx, agentId) || isHostAgent(c, agentId)) return { location: plain, cookies: [] };
  if (!published)
    return {
      location: `https://${c.domain}/_agentlab/t3/${urlQuote(agentId, '')}?next=${urlQuote(path, '')}`,
      cookies: [],
    };
  try {
    const io = v.hub.fetch ? { fetch: v.hub.fetch } : {};
    const signedIn = signIn(t3Base(v, agentId), browser, () => mint(v, agentId), io);
    return { location: plain, cookies: await Effect.runPromise(signedIn) };
  } catch (error) {
    v.hub.log.warn(`opened ${agentId}'s T3 without signing in: ${error instanceof Error ? error.message : ''}`);
    return { location: plain, cookies: [] };
  }
}

// The viewer's own agents with the T3 apps paired to them: where the web app may open a chat in an app first.
export async function t3Apps(
  v: View,
): Promise<{ agents: { agent: string; environment: string; phone: boolean; desktop: boolean }[] }> {
  const ids = [...agents(v.ctx.cluster).keys()].filter((id) => mine(v.ctx, id));
  const rows = await Promise.all(
    ids.map(async (agent) => {
      const environment = v.hub.t3.environment(agent);
      const devices = environment
        ? await v.hub.agents.get(agent, 'devices', {}).then(
            (out) => out.devices,
            () => [],
          )
        : [];
      return {
        agent,
        environment,
        phone: devices.some((d) => d.app === 'phone'),
        desktop: devices.some((d) => d.app === 'desktop'),
      };
    }),
  );
  return { agents: rows.filter((r) => r.environment) };
}
