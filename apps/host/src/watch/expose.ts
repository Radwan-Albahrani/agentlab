// Agents' public URLs ([public]). An agent's `agentlab expose` / `unexpose` is a request on the agent-requests intake
// (agent-requests.ts), done as a `request` job (jobs/requests.ts) for the agent whose disk the file was on, never one
// the request names. An expose is saved as pending: it is served only once the agent's owner (or an admin) approves it
// on the hub, which signs that approval (@agentlab/contracts/approval) with a key no agent can read; the host checks it
// here with the hub's public key. The owner or an admin may also remove any route (the hub, `agentctl public rm`).
//
// Each change rewrites the routes' state (<data>/state/public-routes.json), the edge's file
// (<data>/rendered/edge/public.yml, which Traefik watches: live without an apply), the hub's view
// (<data>/rendered/public-routes.json) and each agent's own list (~/.agentlab/exposed.json). With [public] off, the
// host writes none of the last three and removes them. No Cloudflare call: `agentctl apply` set the tunnel up once.
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  checkExpose,
  EXPOSE_APPROVAL,
  EXPOSED_FILE,
  exposeParts,
  hubUrls,
  parseState,
  PUBLIC_EDGE_FILE,
  PUBLIC_STATE,
  PUBLIC_VIEW,
  publicEdgeText,
  publicReadyFor,
  publicView,
  readPublicReady,
  routeHost,
  withoutRoute,
  withRoute,
  type ClusterJson,
  type PublicRoute,
  type ViewRoute,
} from '@agentlab/cluster';
import { APPROVAL_MAX_AGE_S, readApproval } from '@agentlab/contracts/approval';
import { writeFileAtomic } from '@agentlab/files';
import { SafeFolder } from '@agentlab/files/safe';
import type { PublicAnswer, PublicRequest } from '@agentlab/requests';
import type { Host } from '../context.ts';
import type { Answer } from './agent-requests.ts';

export const USED_APPROVALS = 'public-approvals.json'; // under <data>/state: approvals already used, by id
export const APPROVERS = 'approvers'; // under <data>: each agent's public approval keys (agentctl apply.approvalKeys)

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function writeIfChanged(path: string, text: string, mode = 0o644): void {
  if (readText(path) === text) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, text, { mode });
}

function saveRoutes(host: Host, routes: readonly PublicRoute[]): void {
  writeIfChanged(join(host.paths.state, PUBLIC_STATE), `${JSON.stringify({ routes }, null, 2)}\n`, 0o600);
}

// The routes of agents still in the cluster: a removed agent's routes are dropped for good (and the drop saved), so a
// new agent given the same id never inherits them.
export function loadRoutes(host: Host): PublicRoute[] {
  const text = readText(join(host.paths.state, PUBLIC_STATE));
  const all = parseState(text);
  const ids = new Set(host.cluster().agents.map((a) => a.id));
  const kept = all.filter((r) => ids.has(r.agent));
  if (kept.length !== all.length) {
    saveRoutes(host, kept);
    const gone = [...new Set(all.filter((r) => !ids.has(r.agent)).map((r) => r.agent))];
    host.store.event('agent', `public routes of ${gone.join(', ')} dropped`, 'the agent is no longer in the cluster');
  }
  return kept;
}

// A view's route and whether it is served now: approved, and the public side ready for this pattern.
export interface ShownRoute extends ViewRoute {
  live: boolean;
  why: string; // why it is not served yet ('' when it is)
}

export function shownRoutes(host: Host, cluster: ClusterJson, routes: readonly PublicRoute[]): ShownRoute[] {
  const ready = publicReadyFor(readPublicReady(host.paths.state), cluster.public.hostname);
  return publicView(cluster, routes).map((r) => {
    if (r.status === 'pending')
      return { ...r, live: false, why: `waiting for ${ownerOf(cluster, r.agent)}'s approval` };
    return ready.live ? { ...r, live: true, why: '' } : { ...r, live: false, why: ready.why };
  });
}

const listed = new WeakMap<Host, string>(); // what the agents' lists were last written from

// The agent's ~/.agentlab/exposed.json, written (text) or removed (undefined).
function agentList(host: Host, agent: string, home: string, text: string | undefined): void {
  try {
    if (text === undefined) {
      using folder = new SafeFolder(home, dirname(EXPOSED_FILE));
      if (folder.exists('exposed.json')) folder.remove('exposed.json');
      return;
    }
    using folder = new SafeFolder(home, dirname(EXPOSED_FILE), { create: true });
    if (folder.read('exposed.json') !== text) folder.write('exposed.json', text);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (text === undefined && (code === 'ENOENT' || code === 'ENOTDIR')) return;
    host.store.event('agent', `${agent}: public routes list not written`, code ?? String(error), false);
  }
}

// The state, then (with [public] on) the edge's routes, the hub's view and each agent's own list, from `routes`. Each
// file is written only when it differs; the agents' lists only when what they show changed. With [public] off, the
// edge's file, the view and the agents' lists are removed.
export function publish(host: Host, routes: PublicRoute[]): void {
  const cluster = host.cluster();
  const ids = new Set(cluster.agents.map((a) => a.id));
  saveRoutes(
    host,
    routes.filter((r) => ids.has(r.agent)),
  );
  const on = cluster.public.enabled && Boolean(cluster.public.hostname);
  const view = on ? shownRoutes(host, cluster, routes) : [];
  if (on) {
    writeIfChanged(join(host.paths.rendered, PUBLIC_EDGE_FILE), publicEdgeText(cluster, routes));
    writeIfChanged(join(host.paths.rendered, PUBLIC_VIEW), `${JSON.stringify(view, null, 2)}\n`);
  } else {
    rmSync(join(host.paths.rendered, PUBLIC_EDGE_FILE), { force: true });
    rmSync(join(host.paths.rendered, PUBLIC_VIEW), { force: true });
  }
  const key = JSON.stringify([on, cluster.agents.map((a) => [a.id, a.path]), view]);
  if (listed.get(host) === key) return;
  for (const a of cluster.agents) {
    const home = join(a.path, 'home');
    if (!a.path || !existsSync(home)) continue;
    const mine = view.filter((r) => r.agent === a.id);
    agentList(host, a.id, home, on ? JSON.stringify({ enabled: true, routes: mine }, null, 2) : undefined);
  }
  listed.set(host, key);
}

// The routes as they are, published again: a changed pattern, readiness, or agent list (the watcher's checks).
export function syncPublic(host: Host): void {
  publish(host, loadRoutes(host));
}

function ownerOf(cluster: ClusterJson, agent: string): string {
  return cluster.agents.find((a) => a.id === agent)?.owner || 'your owner';
}

// Where the owner approves the agent's routes: its page on the hub.
export function approveLink(cluster: ClusterJson, agent: string): string {
  return `${hubUrls(cluster).url}/agents/${agent}#public`;
}

// The answer for a route as it stands: waiting on its owner, served, or saved but not live yet.
function standing(host: Host, cluster: ClusterJson, route: PublicRoute): Answer {
  const url = `https://${routeHost(cluster.public.hostname, route.agent, route.name)}${route.path}`;
  const data = (status: PublicAnswer['status'], live: boolean): PublicAnswer => ({
    name: route.name,
    url,
    status,
    live,
  });
  if (route.status === 'pending') {
    const said = `waiting for ${ownerOf(cluster, route.agent)}'s approval in the hub: ${approveLink(cluster, route.agent)}`;
    return [true, said, data('pending', false)];
  }
  const ready = publicReadyFor(readPublicReady(host.paths.state), cluster.public.hostname);
  if (!ready.live) return [true, `saved, not live yet: ${ready.why}`, data('approved', false)];
  return [true, `port ${route.port} is public at ${url}`, data('approved', true)];
}

// One request of `agent`'s: the routes after it and the answer. An expose is new and pending unless the same name
// already holds this port and path (then it stays as it is: approved, or pending on the same approval); a changed port
// or path is a new request that needs a new approval, and stops serving the old one meanwhile.
export function decide(
  host: Host,
  cluster: ClusterJson,
  agent: string,
  request: PublicRequest,
  routes: PublicRoute[],
  now = Date.now(),
): [PublicRoute[], Answer] {
  if (request.action === 'unexpose') {
    if (!routes.some((r) => r.agent === agent && r.name === request.name)) {
      return [routes, [false, `you have no public route named ${request.name.slice(0, 40)}`]];
    }
    const removed: PublicAnswer = { name: request.name, status: 'removed', live: false };
    return [withoutRoute(routes, agent, request.name), [true, `${request.name} is no longer public`, removed]];
  }
  const ask = { name: request.name, port: request.port, path: request.path };
  const checked = checkExpose(cluster, agent, ask, routes, now);
  if (!checked.ok) return [routes, [false, checked.why]];
  const want = checked.route;
  const had = routes.find((r) => r.agent === agent && r.name === want.name);
  if (had && had.port === want.port && had.path === want.path) return [routes, standing(host, cluster, had)];
  return [withRoute(routes, want), standing(host, cluster, want)];
}

// The job's work for a public request: the routes changed and published, then the answer.
export function performPublic(host: Host, agent: string, request: PublicRequest): Answer {
  const cluster = host.cluster();
  const [routes, answer] = decide(host, cluster, agent, request, loadRoutes(host));
  publish(host, routes);
  return answer;
}

function publicKey(host: Host, agent: string): string {
  // the hub's key alone: a channels service's button press is not taken for a public route
  return readText(join(host.paths.data, APPROVERS, agent, 'hub.pub')) ?? '';
}

// Approvals already used (id -> epoch s), those past twice their age dropped; true when `id` was new and is used now.
function useOnce(host: Host, id: string, now: number): boolean {
  const path = join(host.paths.state, USED_APPROVALS);
  let used: Record<string, number> = {};
  try {
    const got = JSON.parse(readText(path) ?? '{}') as unknown;
    if (typeof got === 'object' && got !== null && !Array.isArray(got)) used = got as Record<string, number>;
  } catch {
    // unreadable: none kept, and an approval this old was refused for its age anyway
  }
  const kept = Object.fromEntries(
    Object.entries(used).filter(([, at]) => typeof at === 'number' && now - at < 2 * APPROVAL_MAX_AGE_S),
  );
  if (id in kept) return false;
  kept[id] = now;
  writeIfChanged(path, `${JSON.stringify(kept)}\n`, 0o600);
  return true;
}

export interface Done {
  ok: boolean;
  message: string;
}

// The owner's Approve from the hub: the hub's signed approval, which must name this agent's pending route exactly as it
// is now (name, port, path and when it was asked), be fresh, and not have been used before.
export function approveRoute(host: Host, token: string, nowS = Date.now() / 1000): Done {
  const agent = unsignedParts(token)?.agent ?? '';
  const approval = agent ? readApproval(token, (by) => (by === 'hub' ? publicKey(host, agent) : '')) : null;
  if (!approval) return { ok: false, message: 'the approval is not signed by the hub' };
  const asked = approval.action === EXPOSE_APPROVAL ? exposeParts(approval.value) : null;
  if (!asked || asked.agent !== agent) return { ok: false, message: 'the approval is for something else' };
  if (Math.abs(nowS - approval.at) > APPROVAL_MAX_AGE_S) return { ok: false, message: 'the approval ran out' };
  const routes = loadRoutes(host);
  const route = routes.find((r) => r.agent === asked.agent && r.name === asked.name);
  if (!route) return { ok: false, message: `${asked.agent} has no public route ${asked.name}` };
  if (route.port !== asked.port || route.path !== asked.path || route.at !== asked.at)
    return { ok: false, message: 'the route changed since you saw it' };
  if (route.status === 'approved') return { ok: false, message: `${asked.name} is approved already` };
  if (!useOnce(host, approval.id, nowS)) return { ok: false, message: 'the approval was used already' };
  const approved: PublicRoute = {
    ...route,
    status: 'approved',
    approvedAt: Math.round(nowS * 1000),
    approvedBy: asked.by,
  };
  const next = routes.map((r) => (r === route ? approved : r));
  publish(host, next);
  const [, said] = standing(host, host.cluster(), approved);
  host.store.event('agent', `${asked.agent}: ${asked.name} approved by ${asked.by}`, said, true);
  return { ok: true, message: said };
}

// The agent an approval token names, read before its signature is checked (only to pick the key that checks it).
function unsignedParts(token: string): { agent: string } | null {
  try {
    const body = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8')) as {
      value?: unknown;
    };
    const parts = typeof body.value === 'string' ? exposeParts(body.value) : null;
    return parts ? { agent: parts.agent } : null;
  } catch {
    return null;
  }
}

// A route taken off by its owner or an admin (the hub's Remove or Decline, `agentctl public rm`): no approval needed.
export function removeRoute(host: Host, agent: string, name: string, by: string): Done {
  const routes = loadRoutes(host);
  if (!routes.some((r) => r.agent === agent && r.name === name))
    return { ok: false, message: `${agent} has no public route ${name.slice(0, 40)}` };
  publish(host, withoutRoute(routes, agent, name));
  const message = `${name} of ${agent} is no longer public`;
  host.store.event('agent', `${agent}: ${name} removed by ${by}`, message, true);
  return { ok: true, message };
}

// Every route with where it stands, for the hub and `agentctl public ls`.
export function listRoutes(host: Host): ShownRoute[] {
  const cluster = host.cluster();
  if (!cluster.public.enabled || !cluster.public.hostname) return [];
  return shownRoutes(host, cluster, loadRoutes(host));
}
