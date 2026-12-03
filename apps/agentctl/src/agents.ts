// `agentctl agent add | set | remove | list | adopt`.
import { readFileSync, statSync } from 'node:fs';
import * as apply from './apply.ts';
import * as cloudflare from './cloudflare.ts';
import * as config from './config.ts';
import type { AgentCfg, Cluster } from './config.ts';
import * as deploy from './deploy.ts';
import * as diskimages from './diskimages.ts';
import * as disks from './disks.ts';
import * as render from './render.ts';
import * as tomledit from './tomledit.ts';
import { exists, Failed, isDir, Needs, needRoot, Plan, say, warn, writeIfChanged } from './util.ts';

export interface AgentRow {
  id: string;
  owner: string;
  memory: string;
  cpus: number;
  path: string;
}

export function listing(cfg: Cluster): AgentRow[] {
  const rows = cfg.agents.map((a) => ({ id: a.id, owner: a.owner, memory: a.memory, cpus: a.cpus, path: a.path }));
  for (const r of rows)
    say(`  ${r.id.padEnd(16)} ${r.owner.padEnd(32)} ${r.memory.padStart(5)} RAM  ${r.cpus} CPU  ${r.path}`);
  return rows;
}

export async function adopt(cfg: Cluster, agentId: string): Promise<{ adopted: string | null }> {
  needRoot('agentctl agent adopt');
  const a = config.agent(cfg, agentId);
  if (await apply.adopt(a, new Plan(false))) return { adopted: agentId };
  say(`  ${agentId}: nothing to do (already onboarded, or no Claude / Codex sign-in in ${a.path}/home)`);
  return { adopted: null };
}

// {key: value} for the agent block: memory as given ('12g'), cpus as a number; 'default' means null (drop it).
export function limits(
  memory: string | null = null,
  cpus: string | null = null,
): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  if (memory !== null) out['memory'] = memory === 'default' ? null : memory.toLowerCase();
  if (cpus !== null) {
    if (cpus === 'default') out['cpus'] = null;
    else {
      const n = Number(cpus);
      if (!Number.isFinite(n) || (!cpus.includes('.') && !Number.isInteger(n)) || cpus.trim() === '') {
        throw new Failed(`invalid literal for cpus: '${cpus}'`);
      }
      out['cpus'] = n;
    }
  }
  return out;
}

function edited(fn: () => string): string {
  try {
    return fn();
  } catch (error) {
    if (error instanceof Failed) throw error;
    throw new Failed((error as Error).message);
  }
}

export async function add(
  configPath: string,
  agentId: string,
  owner: string,
  dry = false,
  memory: string | null = null,
  cpus: string | null = null,
): Promise<apply.Applied> {
  const text = readFileSync(configPath, 'utf8');
  const extra = Object.fromEntries(
    Object.entries(limits(memory, cpus)).filter((e): e is [string, string | number] => e[1] !== null),
  );
  const ports = nextPorts(config.loads(text));
  const next = edited(() => tomledit.addAgent(text, agentId, owner.toLowerCase(), extra, ports));
  if (Object.keys(ports).length) {
    say(
      `${agentId} is published like the others: ${Object.entries(ports)
        .map(([t, p]) => `${t} ${p}`)
        .join(', ')}`,
    );
  }
  const cfg = config.loads(next);
  if (dry) {
    await new Plan(true).do(`add agent ${agentId} (${owner}) to ${configPath}`);
    return apply.apply(cfg, configPath, true);
  }
  needRoot('agentctl agent add');
  writeIfChanged(configPath, next);
  say(`added ${agentId} (${owner}) to ${configPath}`);
  const out = await apply.apply(cfg, configPath);
  await cloudflareNames(configPath);
  return out;
}

// With Cloudflare set up, its names and routes follow the agents (pair hosts, the people allowed in).
export async function cloudflareNames(configPath: string): Promise<void> {
  const cfg = config.load(configPath);
  if (!cloudflare.configured(cfg)) return;
  if (cfg.auth.ingress !== 'cloudflared' && cfg.auth.mode !== 'cloudflare-access') return;
  say('Cloudflare: updating names, routes and who may sign in');
  try {
    await cloudflare.setup(cfg, new Plan(false), configPath);
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    warn(`the agents are up, but Cloudflare was not updated: ${error.message} (agentctl cloudflare setup retries it)`);
  }
}

// When agents are published on host ports, the next free block laid out like the last agent's (7101-7105, 7111-7115
// -> 7121-7125); {} when none are.
export function nextPorts(cfg: Cluster): Record<string, number> {
  const shown = cfg.agents.map((a) => a.publish).filter((p) => Object.keys(p).length);
  const last = shown.at(-1);
  if (!last) return {};
  const agents = new Set(shown.flatMap((p) => Object.values(p)));
  const used = new Set([...agents, ...(cfg.hub.publish ? [cfg.hub.publish] : [])]);
  const low = Math.min(...Object.values(last));
  const offsets = Object.entries(last)
    .sort(([, a], [, b]) => a - b)
    .map(([tool, port]): [string, number] => [tool, port - low]);
  let base = (Math.floor(Math.max(...agents) / 10) + 1) * 10 + (low % 10);
  while (offsets.some(([, o]) => used.has(base + o) || base + o > 65535)) base += 10;
  if (base + Math.max(...offsets.map(([, o]) => o)) > 65535) {
    throw new Needs('no free host ports left to publish a new agent on: set [agents.publish] by hand');
  }
  return Object.fromEntries(offsets.map(([tool, o]) => [tool, base + o]));
}

// Change an agent's memory or CPUs; apply redeploys only that agent (once it is not mid-turn).
export async function setLimits(
  configPath: string,
  agentId: string,
  memory: string | null = null,
  cpus: string | null = null,
  dry = false,
): Promise<apply.Applied> {
  const text = readFileSync(configPath, 'utf8');
  config.agent(config.load(configPath), agentId);
  const changes = limits(memory, cpus);
  if (!Object.keys(changes).length) throw new Needs('nothing to change: give --memory and/or --cpus');
  let next = text;
  for (const [key, value] of Object.entries(changes))
    next = edited(() => tomledit.setAgentKey(next, agentId, key, value));
  const cfg = config.loads(next);
  const a = config.agent(cfg, agentId);
  say(`${agentId}: ${a.memory} memory, ${a.cpus} CPUs`);
  if (dry) return apply.apply(cfg, configPath, true);
  needRoot('agentctl agent set');
  writeIfChanged(configPath, next);
  return apply.apply(cfg, configPath);
}

// What becomes of the agent's per-person disk, which `agent remove` keeps: said, so nobody thinks it went.
export function personDisk(cfg: Cluster, a: AgentCfg): string[] {
  if (cfg.storage.mode !== 'per-person') return [];
  const name = config.person(a.owner);
  const img = `${cfg.data}/disks/${name}.img`;
  const others = cfg.agents.filter((b) => b.id !== a.id && config.person(b.owner) === name).map((b) => b.id);
  if (others.length) return [`keep the ${name} disk ${img}: used by their other agents (${others.join(', ')})`];
  const real = exists(img) ? ` (${((statSync(img).blocks * 512) / 2 ** 30).toFixed(1)} GiB)` : '';
  return [
    `keep the ${name} disk ${img}${real}: ${a.owner} has no other agent; remove it with \`${diskimages.removeCommand(name)}\``,
  ];
}

export async function remove(
  configPath: string,
  agentId: string,
  keepData = false,
  yes = false,
  dry = false,
): Promise<{ plan: string[] }> {
  const text = readFileSync(configPath, 'utf8');
  const cfg = config.load(configPath);
  config.agent(cfg, agentId);
  const tied = cfg.companions.filter((c) => c.agent === agentId).map((c) => c.name);
  if (tied.length)
    throw new Needs(`${agentId} has companions (${tied.join(', ')}): remove their [[companions]] blocks first`);
  const next = edited(() => tomledit.removeAgent(text, agentId));
  const nextCfg = config.loads(next);
  const a = config.agent(cfg, agentId);
  const size = isDir(a.path) ? `${(disks.du(a.path) / 2 ** 30).toFixed(1)} GiB` : 'missing';
  const planText = [
    `remove the [[agents]] block for ${agentId} from ${configPath}`,
    `stop and delete the stack agentlab-agent-${agentId} (its containers)`,
    `remove the network ${render.network(agentId)}`,
    `remove ${agentId} from the Cloudflare Access policy (if configured)`,
    keepData ? `keep ${a.path} (${size})` : `DELETE ${a.path} (${size}): their home, workspace, T3 chats, all of it`,
    ...personDisk(cfg, a),
  ];
  for (const line of planText) say(`  ${line}`);
  if (dry) return { plan: planText };
  if (!keepData && !yes)
    throw new Needs(`this deletes ${agentId}'s data for good: re-run with --yes, or with --keep-data to keep it`);
  needRoot('agentctl agent remove');
  const plan = new Plan(false);
  await deploy.remove(cfg, `agentlab-agent-${agentId}`, plan);
  await deploy.removeNetwork(render.network(agentId), plan);
  writeIfChanged(configPath, next);
  await apply.apply(nextCfg, configPath);
  await cloudflareNames(configPath);
  if (!keepData) await disks.removeAgentFiles(a, plan);
  return { plan: planText };
}
