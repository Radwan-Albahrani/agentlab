// "Open T3" from a page on the short tailnet name while T3 is on HTTPS: its session cookie must be set on the full name,
// so the hub sends the browser through its own HTTPS address first, with a pass only this hub can make.
import { pathPass } from '@agentlab/platform/auth';
import { agents, httpsOnly, ownName, type ClusterJson } from '@agentlab/platform/cluster';

// The hub's HTTPS address to go on to, or '' when the cookie would reach T3 from here anyway.
export function hop(c: ClusterJson, asked: { host: string; agent: string; path: string; to: string }): string {
  const port = agents(c).get(asked.agent)?.publish['t3'];
  const hub = c.https_served?.[String(c.hub.publish)];
  if (port === undefined || !hub || !c.https_served?.[String(port)]) return '';
  // a T3 that takes https alone is linked on the full name from any page, so every other name goes through the hub
  if (!httpsOnly(c, port) && !ownName(c, asked.host)) return '';
  if (asked.host.toLowerCase() === c.domain.toLowerCase()) return '';
  const pass = pathPass(`${asked.path} ${asked.to}`);
  const query = new URLSearchParams({ to: asked.to, pass }).toString();
  return `https://${c.domain}:${hub}${asked.path}?${query}`;
}
