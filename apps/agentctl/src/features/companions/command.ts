// Companions: <data>/state/companions.json is the source of truth; cluster.toml [[companions]] only seeds it once. A
// companion's chat apps are the channels it is attached to (channelops.ts).
import { isCompanionName, RESERVED } from '@agentlab/core/names';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as apply from '@/features/apply/command.ts';
import * as config from '@/utils/config.ts';
import type { Cluster } from '@/utils/config.ts';
import { deploy, render } from '@/features/stacks/index.ts';
import { exists, Failed, isDir, Needs, needRoot, Plan, run, say, stamp } from '@/utils/util.ts';

export async function create(
  configPath: string,
  agentId: string,
  name: string,
  displayName = '',
): Promise<{ companion: string; agent: string }> {
  needRoot('agentctl companion create');
  const cfg = config.load(configPath);
  config.agent(cfg, agentId);
  const policy = cfg.companion_policy;
  if (!policy.self_service) {
    throw new Needs('agents may not create companions here ([companion_policy] self_service = false): ask an admin');
  }
  if (!isCompanionName(name) || RESERVED.has(name))
    throw new Failed(`'${name}': a companion name is 2-30 lowercase letters, digits and dashes`);
  if (cfg.companions.some((c) => c.name === name)) throw new Failed(`the name ${name} is taken; pick another`);
  const mine = cfg.companions.filter((c) => c.agent === agentId);
  if (policy.max_per_agent && mine.length >= policy.max_per_agent) {
    throw new Failed(
      `${agentId} already has ${mine.length} companions (the limit is ${policy.max_per_agent}); remove one first`,
    );
  }
  config.persistSeeds(cfg);
  const state = config.loadState(cfg.data);
  state.companions.push({
    name,
    display_name: (displayName || name).slice(0, 60),
    agent: agentId,
    created_at: stamp(true),
  });
  config.saveState(cfg.data, state);
  await apply.apply(config.load(configPath), configPath, false, null, false, new Set([`agentlab-companion-${name}`]));
  say(`companion ${name} created for ${agentId}: attach it to a channel to reach it in a chat app`);
  return { companion: name, agent: agentId };
}

// Stops and deletes one of the agent's companions; its data is archived, its code (the agent's checkout) stays.
export async function remove(
  configPath: string,
  agentId: string,
  name: string,
): Promise<{ companion: string; agent: string }> {
  needRoot('agentctl companion remove');
  const cfg = config.load(configPath);
  const comp = cfg.companions.find((c) => c.name === name);
  if (!comp || comp.agent !== agentId) throw new Failed(`${agentId} has no companion ${name}`);
  config.persistSeeds(cfg);
  const plan = new Plan(false);
  await deploy.remove(cfg, `agentlab-companion-${name}`, plan);
  const state = config.loadState(cfg.data);
  state.companions = state.companions.filter((e) => e['name'] !== name);
  config.saveState(cfg.data, state);
  await archive(`${cfg.data}/companions`, name, plan);
  await archive(`${cfg.data}/queues`, `companion-${name}`, plan);
  await apply.apply(config.load(configPath), configPath, false, null, false, new Set());
  say(`companion ${name} removed; its code stays in ${render.companionCheckout(cfg, comp)}`);
  return { companion: name, agent: agentId };
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Move <folder>/<name> to <folder>/.removed/<name>-<date>, kept like every removed companion's data.
export async function archive(folder: string, name: string, plan: Plan): Promise<void> {
  const src = `${folder}/${name}`;
  if (!isDir(src)) return;
  const base = `${folder}/.removed/${name}-${today()}`;
  let dest = base;
  for (let n = 2; exists(dest); n++) dest = `${base}-${n}`;
  mkdirSync(dirname(dest), { recursive: true });
  await plan.do(`archive ${src} to ${dest}`, null, () => run(['mv', '--', src, dest]));
}

export function ownerOf(cfg: Cluster, name: string): string {
  const comp = cfg.companions.find((c) => c.name === name);
  if (!comp) throw new Failed(`no companion ${name}`);
  return comp.agent;
}
