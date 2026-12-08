// `agentctl channel add|remove|list|attach|detach|move|rename`: each one change to <data>/state/channels.json (the
// source of truth), then an apply of the stacks it touches. The service picks a changed attachment up from its rendered file.
import { adapter as registered, isChatApp, sharable } from '@agentlab/core/chat-apps';
import type { ChannelAttach, ChannelsState, ClusterChannel } from '@agentlab/platform/cluster';
import { invoke } from '@agentlab/core';
import { channels as api, CHANNELS_PORT, ChannelId, collision, Trigger } from '@agentlab/core/channels';
import { ChannelLabel } from '@agentlab/core/host';
import { COMPANION_PORT } from '@agentlab/core/hub-companion';
import { dirname, join } from 'node:path';
import * as apply from './apply.ts';
import * as channels from './channels.ts';
import { archive } from './companions.ts';
import * as config from './config.ts';
import type { Cluster } from './config.ts';
import * as deploy from './deploy.ts';
import { Failed, needRoot, Plan, readText, run, say, warn } from './util.ts';

// The person's channels service as the host reaches it (its address on their channels network), or '' when it is down.
export function serviceBase(cfg: Cluster, who: string): string {
  const cid = deploy.containers(cfg, channels.stackName(who), 'channels')[0];
  if (!cid) return '';
  const net = channels.networkOf(who);
  const [rc, out] = run(['docker', 'inspect', '-f', `{{(index .NetworkSettings.Networks "${net}").IPAddress}}`, cid], {
    check: false,
  });
  const ip = out.trim();
  return rc === 0 && ip && ip !== '<no value>' ? `http://${ip}:${CHANNELS_PORT}` : '';
}

// The person a channel is for: an agent owner's email, an agent (its owner), or the person's name itself.
export function personFor(cfg: Cluster, owner: string): string {
  const agent = cfg.agents.find((a) => a.id === owner);
  if (agent) return config.person(agent.owner);
  const who = config.person(owner);
  if (cfg.agents.some((a) => config.person(a.owner) === who)) return who;
  throw new Failed(`${owner} is no agent and owns none: a channel belongs to someone with an agent`);
}

function stateOf(cfg: Cluster): ChannelsState {
  return config.loadChannels(cfg.data);
}

function find(cfg: Cluster, id: string): ClusterChannel {
  const c = cfg.channels.find((x) => x.id === id);
  if (!c) throw new Failed(`no channel ${id} (agentctl channel list)`);
  return c;
}

// Write the state with `id`'s record replaced (null: removed), then apply what it touches.
async function change(
  configPath: string,
  cfg: Cluster,
  id: string,
  next: ClusterChannel | null,
  touched: string[],
): Promise<Cluster> {
  const state = stateOf(cfg);
  const at = state.channels.findIndex((c) => c['id'] === id);
  if (next && at >= 0) state.channels[at] = next;
  else if (next) state.channels.push(next);
  else if (at >= 0) state.channels.splice(at, 1);
  config.saveChannels(cfg.data, state);
  const after = config.load(configPath);
  await apply.apply(after, configPath, false, null, false, new Set(touched));
  return after;
}

const stacksOf = (cfg: Cluster, c: ClusterChannel): string[] => [
  channels.stackName(c.owner),
  ...c.attach
    .filter((a) => cfg.companions.some((x) => x.name === a.companion))
    .map((a) => `agentlab-companion-${a.companion}`),
];

export async function add(
  configPath: string,
  id: string,
  app: string,
  owner: string,
  label = '',
): Promise<{ channel: string; app: string; owner: string }> {
  needRoot('agentctl channel add');
  const cfg = config.load(configPath);
  if (!ChannelId.safeParse(id).success)
    throw new Failed(`'${id}': a channel id is 2-41 lowercase letters, digits and dashes, starting with a letter`);
  if (cfg.channels.some((c) => c.id === id)) throw new Failed(`the channel ${id} exists already`);
  if (!isChatApp(app)) throw new Failed(`'${app}' is no chat app`);
  const who = personFor(cfg, owner);
  const channel: ClusterChannel = {
    id,
    app,
    owner: who,
    label: labelOf(label || registered(app).name),
    attach: [],
  };
  await change(configPath, cfg, id, channel, [channels.stackName(who)]);
  say(`channel ${id} added for ${who}: set its secrets, then attach a companion`);
  return { channel: id, app, owner: who };
}

// The service drops the channel first (a WhatsApp one logs its device out while its bridge still runs), then it is
// archived: its secrets and its WhatsApp session, kept like a removed companion's data.
export async function remove(configPath: string, id: string): Promise<{ channel: string }> {
  needRoot('agentctl channel remove');
  const cfg = config.load(configPath);
  const c = find(cfg, id);
  const plan = new Plan(false);
  const base = serviceBase(cfg, c.owner);
  if (base) {
    const rest = cfg.channels.filter((x) => x.owner === c.owner && x.id !== id).map(channels.serviceChannel);
    const control = (readText(join(channels.keysDir(cfg, c.owner), 'control.key')) ?? '').trim();
    try {
      await invoke(
        api.apply,
        { channels: rest },
        { base, headers: { authorization: `Bearer ${control}` }, timeoutMs: 30_000 },
      );
    } catch (error) {
      warn(`the channels service did not drop ${id} itself (${(error as Error).message}); it stops with its stack`);
    }
  }
  const touched = stacksOf(cfg, c);
  const after = await change(configPath, cfg, id, null, touched);
  await archive(dirname(channels.secretsOf(cfg, id)), id, plan);
  if (c.app === 'whatsapp') await archive(dirname(channels.sessionOf(cfg, c.owner, id)), id, plan);
  if (!channels.people(after).includes(c.owner)) {
    await deploy.remove(after, channels.stackName(c.owner), plan);
    await deploy.removeNetwork(channels.networkOf(c.owner), plan);
  }
  say(`channel ${id} removed; its secrets and session are archived`);
  return { channel: id };
}

export interface AttachOptions {
  name: string;
  default: boolean;
  triggers: string[];
  access: string[];
}

export async function attach(
  configPath: string,
  id: string,
  companion: string,
  o: AttachOptions,
): Promise<{ channel: string; companion: string }> {
  needRoot('agentctl channel attach');
  const cfg = config.load(configPath);
  const c = find(cfg, id);
  const comp = cfg.companions.find((x) => x.name === companion);
  if (!comp) throw new Failed(`no companion ${companion}`);
  if (channels.personOf(cfg, comp) !== c.owner) throw new Failed(`${companion} works for someone else than ${c.owner}`);
  for (const t of o.triggers)
    if (!Trigger.safeParse(t).success) throw new Failed(`'${t}': a trigger is a / and up to 30 letters or digits`);
  const mine: ChannelAttach = {
    companion,
    name: (o.name || comp.display_name).slice(0, 60),
    default: o.default,
    triggers: o.triggers,
    access: o.access,
    hooks: `http://companion-${companion}:${COMPANION_PORT}`,
    bare_ids: c.attach.find((a) => a.companion === companion)?.bare_ids ?? false, // changing it would rekey its data
  };
  const list = [...c.attach.filter((a) => a.companion !== companion), mine];
  const why = collision(c.app, list);
  if (why) throw new Failed(`${id}: ${why}`);
  await change(configPath, cfg, id, { ...c, attach: list }, [
    channels.stackName(c.owner),
    `agentlab-companion-${companion}`,
  ]);
  say(`${companion} listens on ${id}`);
  return { channel: id, companion };
}

export async function detach(
  configPath: string,
  id: string,
  companion: string,
): Promise<{ channel: string; companion: string }> {
  needRoot('agentctl channel detach');
  const cfg = config.load(configPath);
  const c = find(cfg, id);
  if (!c.attach.some((a) => a.companion === companion)) throw new Failed(`${companion} is not attached to ${id}`);
  const next = { ...c, attach: c.attach.filter((a) => a.companion !== companion) };
  await change(configPath, cfg, id, next, [channels.stackName(c.owner), `agentlab-companion-${companion}`]);
  say(`${companion} no longer listens on ${id}`);
  return { channel: id, companion };
}

// A bot channel's one companion swapped for another of the person's, in one change: the new one keeps the channel's
// default and access, answers by its own name, and the service hands it the threads' routing and the directory.
export async function move(
  configPath: string,
  id: string,
  companion: string,
): Promise<{ channel: string; from: string; companion: string }> {
  needRoot('agentctl channel move');
  const cfg = config.load(configPath);
  const c = find(cfg, id);
  if (sharable(c.app))
    throw new Failed(`${id} is shared by its companions: attach and detach them (agentctl channel attach|detach)`);
  const was = c.attach[0];
  if (!was) throw new Failed(`no companion is on ${id} yet: attach one (agentctl channel attach)`);
  if (was.companion === companion) throw new Failed(`${companion} is on ${id} already`);
  const comp = cfg.companions.find((x) => x.name === companion);
  if (!comp) throw new Failed(`no companion ${companion}`);
  if (channels.personOf(cfg, comp) !== c.owner) throw new Failed(`${companion} works for someone else than ${c.owner}`);
  const next: ChannelAttach = {
    companion,
    name: comp.display_name.slice(0, 60),
    default: was.default,
    triggers: [],
    access: was.access,
    hooks: `http://companion-${companion}:${COMPANION_PORT}`,
    bare_ids: false,
  };
  await change(configPath, cfg, id, { ...c, attach: [next] }, [
    channels.stackName(c.owner),
    `agentlab-companion-${was.companion}`,
    `agentlab-companion-${companion}`,
  ]);
  say(`${id} moved from ${was.companion} to ${companion}`);
  return { channel: id, from: was.companion, companion };
}

// A channel's name on the hub; its WhatsApp bridge, named after it, reconnects with its session.
export async function rename(
  configPath: string,
  id: string,
  label: string,
): Promise<{ channel: string; label: string }> {
  needRoot('agentctl channel rename');
  const cfg = config.load(configPath);
  const c = find(cfg, id);
  const name = labelOf(label);
  const taken = cfg.channels.find(
    (x) => x.owner === c.owner && x.id !== id && x.label.toLowerCase() === name.toLowerCase(),
  );
  if (taken) throw new Failed(`${c.owner} has a channel named ${name} already (${taken.id})`);
  if (name !== c.label) await change(configPath, cfg, id, { ...c, label: name }, [channels.stackName(c.owner)]);
  say(`${id} is named ${name}`);
  return { channel: id, label: name };
}

function labelOf(label: string): string {
  const parsed = ChannelLabel.safeParse(label);
  if (!parsed.success) throw new Failed(`'${label}': a channel name is 1-40 letters, digits and spaces`);
  return parsed.data;
}

const DONE = { PAUSE: 'paused', RESUME: 'connecting again', RESTART: 'reconnecting' } as const;

// Pause, resume or restart a channel: its person's service does it now (nothing in the cluster changes).
export async function control(
  configPath: string,
  id: string,
  event: keyof typeof DONE,
): Promise<{ channel: string; state: string }> {
  needRoot(`agentctl channel ${event.toLowerCase()}`);
  const cfg = config.load(configPath);
  const c = find(cfg, id);
  const base = serviceBase(cfg, c.owner);
  if (!base) throw new Failed(`${c.owner}'s channels service is not running (agentctl apply starts it)`);
  const key = (readText(join(channels.keysDir(cfg, c.owner), 'control.key')) ?? '').trim();
  let state: string;
  try {
    const out = await invoke(
      api.control,
      { channel: id, event },
      { base, headers: { authorization: `Bearer ${key}` }, timeoutMs: 30_000 },
    );
    state = out.state;
  } catch (error) {
    throw new Failed(`the channels service did not ${event.toLowerCase()} ${id}: ${(error as Error).message}`);
  }
  say(`${id} is ${DONE[event]}`);
  return { channel: id, state };
}

export function list(configPath: string): { channels: ClusterChannel[] } {
  const cfg = config.load(configPath);
  if (!cfg.channels.length) say('no channels');
  for (const c of cfg.channels) {
    const who = c.attach.map((a) => `${a.companion}${a.default ? ' (default)' : ''}`).join(', ') || 'no companion';
    say(`${c.id}  ${registered(c.app).name}  ${c.owner}  ${c.label}  -> ${who}`);
  }
  return { channels: cfg.channels };
}
