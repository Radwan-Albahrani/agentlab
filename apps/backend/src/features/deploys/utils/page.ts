// The Manage page: every agent with its limits and disk, disk sizing, the short address, and the host's jobs, the
// deploys among them.
import { httpPorts, httpRefusal, hubUrls, isHostAgent, owners, type ClusterJson } from '@agentlab/platform/cluster';
import type { PlainHttp } from '@agentlab/core/hub-system';
import type { JobView } from '@agentlab/core/jobs';
import { emailKey } from '@agentlab/core/person-rules';
import { t3Choice } from '@agentlab/core/t3-connect-rules';
import { anyPublished, fixedOwner } from '@/features/agents/index.ts';
import type { Ctx, View } from '@/features/display/index.ts';
import { peopleDisks } from '@/core/utils/disks.ts';
import { watcherAlive } from '@/core/host-client.ts';
import { AGENT_STACK, healthy } from '@/core/utils/stacks.ts';

type Json = Record<string, unknown>;

// A host job as the Manage page draws it: queued, running, or finished with whether it worked. Delayed ones (the
// schedules' next runs) aren't changes yet, so the page never sees them.
function manageJob(j: JobView): Json {
  const finished = j.state === 'completed' || j.state === 'failed';
  return {
    id: j.id,
    op: j.name,
    title: j.title,
    state: finished ? (j.state === 'completed' ? 'done' : 'failed') : j.state === 'active' ? 'running' : 'queued',
    queued: j.createdAt,
    ...(j.startedAt ? { started: j.startedAt } : {}),
    ...(finished && j.finishedAt ? { finished: j.finishedAt } : {}),
    ...(finished ? { ok: j.state === 'completed' } : {}),
    ...(j.failedReason ? { message: j.failedReason } : {}),
  };
}

// The admin's agent management: every agent with its limits and disk, disk sizing, and the host's jobs.
export async function manage(v: View): Promise<Json> {
  const c = v.ctx.cluster;
  const snapshot = await v.services.host.snapshot();
  const u = snapshot.usage;
  const perPerson = c.storage.mode === 'per-person';
  const items = snapshot.containers.items;
  const scan = new Map(
    (u?.scan?.stored ? u.scan.items : []).filter((i) => i.path === '').map((i) => [i.agent, i.bytes]),
  );
  const people = peopleDisks(u);
  const host = c.agents.find((a) => isHostAgent(c, a.id));
  // the host agent is no container to resize or remove: [host_agent] in cluster.toml is its settings
  const agentRows = c.agents
    .filter((a) => !isHostAgent(c, a.id))
    .map((a) => {
      const rows = items.filter((r) => r.stack === `${AGENT_STACK}${a.id}`);
      const state = rows.length && rows.every(healthy) ? 'up' : rows.length ? 'starting' : 'down';
      return {
        id: a.id,
        owner: a.owner,
        memory: a.memory,
        cpus: a.cpus,
        customMemory: a.memory !== c.defaults.memory,
        customCpus: a.cpus !== c.defaults.cpus,
        state,
        used: scan.get(a.id) ?? null,
        disk: perPerson ? (people.get(emailKey(a.owner)) ?? null) : null,
        t3: a.t3_connect === undefined ? 'default' : t3Choice(a.t3_connect),
      };
    });
  return {
    agents: agentRows,
    owners: [...new Set(agentRows.map((a) => a.owner).filter(Boolean))].sort(),
    defaults: c.defaults,
    storage: {
      mode: c.storage.mode,
      personSize: c.storage.person_size,
      hostReserve: c.storage.host_reserve,
      host: perPerson ? (u?.pool ?? null) : null,
      pool: perPerson ? null : (u?.pool ?? null),
      people: perPerson
        ? [...owners(c)].map(([email, ids]) => ({
            email,
            agents: ids.filter((id) => !isHostAgent(c, id)),
            ...people.get(email),
          }))
        : [],
    },
    jobs: snapshot.jobs.filter((j) => j.state !== 'delayed').map(manageJob),
    watcher: watcherAlive(snapshot),
    t3: t3Choice(c.t3.connect),
    builds: c.builds.share,
    ...(host ? { host: { id: host.id, t3: host.t3_connect === 'publish' ? 'publish' : 'off' } } : {}),
    ...(c.auth.mode === 'tailscale' ? { http: plainHttp(c) } : {}),
    access: accessSetup(v.ctx),
    ...(c.auth.mode === 'tailscale' ? { address: address(c) } : {}),
    ...(c.auth.mode === 'netbird' ? { netbird: netbirdLinks(c) } : {}),
  };
}

// Whether published ports take plain http beside HTTPS: everyone's switch, and each agent's own.
function plainHttp(c: ClusterJson): PlainHttp {
  const https = Boolean(c.auth.tailscale?.https && c.hub.publish);
  if (!https) return { https, url: '', everyone: true, blocked: '', held: false, agents: [] };
  const everyone = c.auth.tailscale?.http !== false;
  const unserved = (id: string): boolean =>
    httpPorts(c, id).some(([, port]) => c.https_served?.[String(port)] === undefined);
  return {
    https,
    url: hubUrls(c).full,
    everyone,
    blocked: httpRefusal(c, '', 'off'),
    held: !everyone && unserved(''),
    agents: c.agents.map((a) => {
      const fixed = Boolean(a.address_set);
      return {
        id: a.id,
        value: a.tailscale_http === undefined ? 'default' : a.tailscale_http ? 'on' : 'off',
        fixed,
        host: isHostAgent(c, a.id),
        blocked: httpRefusal(c, a.id, 'off'),
        held: !fixed && !(a.tailscale_http ?? everyone) && unserved(a.id),
      };
    }),
  };
}

// Who is linked to which NetBird user: the listed people (owners and admins), with the id pinned for each, if any.
function netbirdLinks(c: ClusterJson): Json {
  const pins = new Map(Object.entries(c.auth.netbird.users).map(([email, id]) => [emailKey(email), id]));
  const listed = [...new Set([...c.agents.map((a) => emailKey(a.owner)), ...c.auth.admins.map(emailKey)])].sort();
  return {
    people: listed.map((email) => ({ email, userId: pins.get(email) ?? '' })),
    usersGroup: c.auth.netbird.users_group,
    adminsGroup: c.auth.netbird.admins_group,
  };
}

// The machine's short tailnet name, which plain-http links use, and the full name beside it.
function address(c: ClusterJson): Json {
  const hub = hubUrls(c);
  return { short: c.short_host, set: c.short_host_set, full: c.domain, hub: hub.url, hubFull: hub.full };
}

// What adding an agent involves here: who it can be for, and how people reach it.
export function accessSetup(ctx: Ctx): Json {
  const auth = ctx.cluster.auth;
  return {
    mode: auth.mode,
    cloudflare: auth.mode === 'cloudflare-access' || auth.ingress === 'cloudflared',
    published: anyPublished(ctx.cluster),
    fixedOwner: fixedOwner(ctx.cluster),
  };
}
