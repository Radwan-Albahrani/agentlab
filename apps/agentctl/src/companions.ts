// Companions: <data>/state/companions.json is the source of truth; cluster.toml [[companions]] only seeds it once.
import { isCompanionName, RESERVED } from '@agentlab/cluster';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as apply from './apply.ts';
import * as config from './config.ts';
import type { Cluster, CompanionApp, CompanionCfg } from './config.ts';
import * as deploy from './deploy.ts';
import * as render from './render.ts';
import { exists, Failed, isDir, Needs, needRoot, Plan, run, say, stamp } from './util.ts';

function apps(list: string[]): CompanionApp[] {
  try {
    return config.companionApps(list);
  } catch (error) {
    throw new Failed((error as Error).message);
  }
}

export async function create(
  configPath: string,
  agentId: string,
  name: string,
  displayName = '',
  wanted: string[] = ['slack'],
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
  const checked = apps(wanted);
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
    apps: checked,
    agent: agentId,
    created_at: stamp(true),
  });
  config.saveState(cfg.data, state);
  await apply.apply(config.load(configPath), configPath, false, null, false, new Set([`agentlab-companion-${name}`]));
  say(`companion ${name} created for ${agentId} on ${checked.join(', ')}`);
  return { companion: name, agent: agentId };
}

// Adds a chat app to one of the agent's companions (one companion, reachable on several apps).
export function connect(
  configPath: string,
  agentId: string,
  name: string,
  app: string,
): Promise<Record<string, string>> {
  return changeApps(configPath, agentId, name, app, true);
}

// Removes a chat app from one of the agent's companions; its last app stays (remove the companion instead).
export function disconnect(
  configPath: string,
  agentId: string,
  name: string,
  app: string,
): Promise<Record<string, string>> {
  return changeApps(configPath, agentId, name, app, false);
}

async function changeApps(
  configPath: string,
  agentId: string,
  name: string,
  app: string,
  add: boolean,
): Promise<Record<string, string>> {
  needRoot(`agentctl companion ${add ? 'connect' : 'disconnect'}`);
  const cfg = config.load(configPath);
  const comp = cfg.companions.find((c) => c.name === name);
  if (!comp || comp.agent !== agentId) throw new Failed(`${agentId} has no companion ${name}`);
  if (cfg.moved.some((m) => m.companion === name))
    throw new Failed(`${name} listens on its person's channels now: agentctl channel attach|detach changes them`);
  const have: string[] = comp.apps;
  if (add && have.includes(app)) throw new Failed(`${name} is already on ${app}`);
  if (!add && !have.includes(app)) throw new Failed(`${name} is not on ${app} (it runs ${have.join(', ')})`);
  if (!add && have.length === 1) throw new Failed(`${app} is the only app of ${name}; remove the companion instead`);
  const next = apps(add ? [...have, app] : have.filter((a) => a !== app));
  config.persistSeeds(cfg);
  if (!add && app === 'whatsapp') await unlinkWhatsapp(cfg, comp, new Plan(false));
  const state = config.loadState(cfg.data);
  for (const entry of state.companions) {
    if (entry['name'] !== name) continue;
    entry['apps'] = next;
    delete entry['app'];
    delete entry['kind'];
  }
  config.saveState(cfg.data, state);
  await apply.apply(config.load(configPath), configPath, false, null, false, new Set([`agentlab-companion-${name}`]));
  say(`companion ${name} now runs on ${next.join(', ')}`);
  return { companion: name, agent: agentId, apps: next.join(',') };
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
  if (comp.apps.includes('whatsapp')) await unlinkWhatsapp(cfg, comp, plan);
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

// Run in its bridge: the password comes from the bridge's own .env, so it is never on a command line on the host.
export const LOGOUT =
  'wget -qO- --header "Authorization: Basic $(sed -n "s/^APP_BASIC_AUTH=//p" /app/.env | tr -d "\\n" | base64)"' +
  ' --header "X-Device-Id: $1" http://127.0.0.1:3000/app/logout';

// Taking WhatsApp off a companion: its bridge logs the device out (so the phone's Linked devices drops it; best effort,
// the bridge may be down), then the session is archived next to removed companions' data.
export async function unlinkWhatsapp(cfg: Cluster, comp: CompanionCfg, plan: Plan): Promise<void> {
  for (const cid of deploy.containers(cfg, `agentlab-companion-${comp.name}`, 'whatsapp')) {
    const cmd = ['docker', 'exec', cid, 'sh', '-c', LOGOUT, 'logout', comp.name];
    await plan.do(`unlink ${comp.name} from the WhatsApp account`, null, () => run(cmd, { check: false }));
  }
  await archive(dirname(render.whatsappData(cfg, comp)), comp.name, plan);
}

export function ownerOf(cfg: Cluster, name: string): string {
  const comp = cfg.companions.find((c) => c.name === name);
  if (!comp) throw new Failed(`no companion ${name}`);
  return comp.agent;
}
