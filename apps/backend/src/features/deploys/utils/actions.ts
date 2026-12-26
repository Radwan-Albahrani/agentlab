// What the Manage page's buttons and the stacks' Deploy ask of the host: add, resize or remove an agent, resize the
// disks, set the short address, deploy a stack. Each is a job on the host's queue (agentctl in its own unit); each
// answers the toast text, and a Refusal carries the reason for the person.
import { dirname } from 'node:path';
import { BUILD_SHARES } from '@agentlab/core/build-rules';
import type { SavedInstructions, SharedInstructions } from '@agentlab/core/hub-parts';
import { readInstructions, revisionOf, sharedFile, tooLong } from '@agentlab/platform/files/instructions';
import { LABEL } from '@agentlab/core/name-rules';
import { RESERVE } from '@agentlab/core/host';
import { EMAIL, ID, RESERVED } from '@agentlab/core/names';
import { emailKey } from '@agentlab/core/person-rules';
import { SIZE } from '@agentlab/core/size-rules';
import { T3_CHOICES } from '@agentlab/core/t3-connect-rules';
import { agents, companions, httpRefusal, isHostAgent } from '@agentlab/platform/cluster';
import { fixedOwner } from '@/features/agents/index.ts';
import type { Ctx, ViewServices } from '@/features/display/index.ts';
import { Refusal } from '@/core/answer.ts';
import { text as str } from '@/core/utils/shapes.ts';

type Json = Record<string, unknown>;

function limitArgs(b: Json): { memory?: string; cpus?: string } {
  const out: { memory?: string; cpus?: string } = {};
  const memory = str(b['memory']).trim().toLowerCase();
  const cpus = str(b['cpus']).trim().toLowerCase();
  if (memory) {
    if (memory !== 'default' && memory !== 'auto' && !SIZE.test(memory))
      throw new Refusal('Memory is a size such as 8g or 16g, or auto.');
    out.memory = memory;
  }
  if (cpus) {
    if (cpus !== 'default' && !cpuCap(cpus)) throw new Refusal('CPUs is a number such as 2 or 4, or auto.');
    out.cpus = cpus;
  }
  return out;
}

const cpuCap = (v: string): boolean => v === 'auto' || (Number(v) > 0 && Number(v) <= 512);

// What agents without their own CPU setting get.
export async function cpusSet(h: ViewServices, ctx: Ctx, b: Json): Promise<string> {
  await h.host.needWatcher();
  const cpus = str(b['cpus']).trim().toLowerCase();
  if (!cpuCap(cpus)) throw new Refusal('CPUs is a number such as 2 or 4, or auto.');
  await h.host.manage(ctx.viewer.email, { op: 'cpus.set', cpus });
  return 'Changing CPUs for everyone; agents it changes restart.';
}

// "Instructions for everyone" as the agents have it now.
export function instructionsNow(h: ViewServices): SharedInstructions {
  const text = readInstructions(sharedFile(dirname(h.env.config))); // cluster.json sits in the rendered folder
  return { text, revision: revisionOf(text) };
}

export async function instructionsSet(h: ViewServices, ctx: Ctx, b: Json): Promise<SavedInstructions> {
  await h.host.needWatcher();
  const text = typeof b['text'] === 'string' ? b['text'] : null;
  if (text === null) throw new Refusal('Nothing to save.');
  const why = tooLong(text);
  if (why) throw new Refusal(why);
  const revision = str(b['revision']);
  return h.host.call(() => h.host.api.instructionsSet({ by: ctx.viewer.email, text, revision }));
}

export async function configDeploy(h: ViewServices, ctx: Ctx, b: Json): Promise<string> {
  const id = str(b['id']);
  if (!h.stacks.list().some((s) => s.id === id)) throw new Refusal('Unknown stack.');
  await h.host.manage(ctx.viewer.email, { op: 'stack.deploy', stack: id });
  return 'Deploying; the result shows under Deploys.';
}

// A Manage agents job for the host queue; the toast text.
export async function manage(h: ViewServices, ctx: Ctx, what: string, b: Json): Promise<string> {
  await h.host.needWatcher();
  const by = ctx.viewer.email;
  const known = agents(ctx.cluster);
  const aid = str(b['id']).trim().toLowerCase();
  if (what === 'add') {
    let email = emailKey(str(b['email']));
    const fixed = fixedOwner(ctx.cluster);
    if (fixed && email && email !== fixed) {
      throw new Refusal(`This setup is for one person (${fixed}): its agents are published straight on the network.`);
    }
    email ||= fixed;
    if (!ID.test(aid)) throw new Refusal('The name is lowercase letters, digits and dashes, starting with a letter.');
    if (RESERVED.has(aid)) throw new Refusal(`${aid} is a name the cluster uses itself; pick another.`);
    if (known.has(aid)) throw new Refusal(`There is already an agent called ${aid}.`);
    if (!EMAIL.test(email)) throw new Refusal('Enter the email address the person signs in with.');
    await h.host.manage(by, { op: 'agent.add', id: aid, email, ...limitArgs(b) });
    return `Adding ${aid}. Follow along below; it takes a few minutes.`;
  }
  if (!known.has(aid)) throw new Refusal('Unknown agent.');
  if (what === 'resize') {
    const args = limitArgs(b);
    if (!args.memory && !args.cpus) throw new Refusal('Nothing to change.');
    await h.host.manage(by, { op: 'agent.set', id: aid, ...args });
    return `Resizing ${aid}; it restarts with the new limits.`;
  }
  const deleteData = b['deleteData'] === true;
  if (deleteData && str(b['confirm']).trim() !== aid) throw new Refusal(`Type ${aid} to confirm deleting its files.`);
  const tied = [...companions(ctx.cluster)].filter(([, a]) => a === aid).map(([n]) => n);
  if (tied.length) throw new Refusal(`${aid} has companions (${tied.join(', ')}): remove them first, on their pages.`);
  await h.host.manage(by, { op: 'agent.remove', id: aid, deleteData });
  return `Removing ${aid}.`;
}

// What everyone, or with an id one agent, may use T3 Connect for.
export async function t3Set(h: ViewServices, ctx: Ctx, b: Json): Promise<string> {
  await h.host.needWatcher();
  const id = str(b['id']).trim().toLowerCase();
  const connect = [...T3_CHOICES, 'default' as const].find((c) => c === str(b['connect']));
  if (id && !agents(ctx.cluster).has(id)) throw new Refusal('Unknown agent.');
  const host = isHostAgent(ctx.cluster, id);
  if (!connect || (connect === 'default' && !id) || (host && connect !== 'off' && connect !== 'publish'))
    throw new Refusal('Unknown T3 Connect setting.');
  await h.host.manage(ctx.viewer.email, { op: 't3.set', ...(id ? { id } : {}), connect });
  return `Changing T3 Connect for ${id || 'everyone'}; an agent it changes restarts.`;
}

// Who may find whose shared builds.
export async function buildsSet(h: ViewServices, ctx: Ctx, b: Json): Promise<string> {
  await h.host.needWatcher();
  const share = BUILD_SHARES.find((s) => s === str(b['share']));
  if (!share) throw new Refusal('Unknown setting.');
  await h.host.manage(ctx.viewer.email, { op: 'builds.set', share });
  return 'Changing shared builds; no agent restarts.';
}

// Whether published ports take plain http beside HTTPS, for everyone or with an id one agent.
export async function httpSet(h: ViewServices, ctx: Ctx, b: Json): Promise<string> {
  await h.host.needWatcher();
  const id = str(b['id']).trim().toLowerCase();
  const to = (['on', 'off', 'default'] as const).find((c) => c === str(b['http']));
  if (!ctx.cluster.auth.tailscale?.https)
    throw new Refusal('Plain http is the only way in here, so there is nothing to switch.');
  const agent = agents(ctx.cluster).get(id);
  if (id && !agent) throw new Refusal('Unknown agent.');
  if (!to || (to === 'default' && !id)) throw new Refusal('Unknown setting.');
  if (agent?.address_set)
    throw new Refusal('[host_agent] address in cluster.toml says where it listens, so this switch leaves it alone.');
  const refusal = httpRefusal(ctx.cluster, id, to);
  if (refusal) throw new Refusal(refusal);
  await h.host.manage(ctx.viewer.email, { op: 'http.set', ...(id ? { id } : {}), http: to });
  return `Changing plain http for ${id || 'everyone'}; what it changes restarts.`;
}

export async function diskSizes(h: ViewServices, ctx: Ctx, b: Json): Promise<string> {
  await h.host.needWatcher();
  const size = str(b['personSize']).trim().toLowerCase();
  const reserve = str(b['hostReserve']).trim().toLowerCase();
  if (size && size !== 'auto' && !SIZE.test(size)) throw new Refusal('The disk size is "auto" or a size such as 80g.');
  if (reserve && !RESERVE.test(reserve))
    throw new Refusal('The host reserve is a share such as 15% or a size such as 64g.');
  if (!size && !reserve) throw new Refusal('Nothing to change.');
  await h.host.manage(ctx.viewer.email, {
    op: 'storage.set',
    ...(size ? { personSize: size } : {}),
    ...(reserve ? { hostReserve: reserve } : {}),
  });
  return 'Resizing disks. Agents on a disk that shrinks stop for a few minutes.';
}

// The short tailnet name links use: a name, or '' to find it again.
export async function shortHost(h: ViewServices, ctx: Ctx, b: Json): Promise<string> {
  if (ctx.cluster.auth.mode !== 'tailscale') throw new Refusal('A short address is for a cluster on a tailnet.');
  await h.host.needWatcher();
  const name = str(b['shortHost']).trim().toLowerCase();
  if (name && !LABEL.test(name)) throw new Refusal('The short address is one name with no dots, such as box.');
  await h.host.manage(ctx.viewer.email, { op: 'address.set', shortHost: name || 'auto' });
  return name ? `Links will use ${name}.` : 'Looking for the short address.';
}
