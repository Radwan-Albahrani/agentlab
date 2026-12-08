// What the page shows: each item is 'show', 'present' (hidden while presenting) or 'hide'; hidden things are never sent.
import type { ClusterJson } from '@agentlab/platform/cluster';
import { join } from 'node:path';
import { companions, displayName, ids } from './cluster.ts';
import { readObject, Refusal, writeJson } from './store/files.ts';

export type Mode = 'show' | 'present' | 'hide';
const INFRA: Mode = 'present';

// (part, label, default) for the companion.<part> keys that are parts of every companion's page
export const COMPANION_PARTS: readonly (readonly [string, string, Mode])[] = [
  ['approvals', 'Approvals waiting on you', 'show'],
  ['ask', 'Ask box (post or poll in a channel)', 'show'],
  ['polls', 'Polls and who voted', 'show'],
  ['pulls', 'Pull requests and reviews', 'show'],
  ['delivered', 'Who received what', 'show'],
  ['settings', 'Companion settings', INFRA],
];
export const COMPANION_PART_KEYS: ReadonlySet<string> = new Set(COMPANION_PARTS.map(([part]) => part));

export interface Item {
  group: string;
  key: string;
  label: string;
  default: Mode;
}

export interface Display {
  presenting: boolean;
  items: Record<string, string>;
}

function item(group: string, key: string, label: string, mode: Mode): Item {
  return { group, key, label, default: mode };
}

// Everything that can be hidden, in the order the Display screen lists it.
export function items(c: ClusterJson): Item[] {
  const out = [
    item('Overview', 'overview.tiles', 'Key numbers', 'show'),
    item('Overview', 'overview.needs', 'Needs you', 'show'),
    item('Overview', 'overview.now', 'What the agents are doing now (chat titles)', 'show'),
    item('Overview', 'overview.activity', 'Recent activity', 'show'),
    item('Overview', 'overview.stacks', 'Stacks', INFRA),
    item('Agents', 'page.agents', 'All agents page', 'show'),
    ...ids(c).map((p) => item('Agents', `profile.${p}`, `${p} agent`, 'show')),
    item('Agents', 'agent.resources', 'Memory and heavy jobs', INFRA),
    item('Agents', 'agent.containers', 'Containers on agent pages', INFRA),
    item('Agents', 'agent.pairing', 'Pair a device', INFRA),
    item('Agents', 'agent.env', 'Environment variables', INFRA),
  ];
  for (const [name, agent] of companions(c)) {
    out.push(item('Companions', `companion.${name}`, `${displayName(c, name)} (${agent})`, 'show'));
  }
  out.push(...COMPANION_PARTS.map(([part, label, mode]) => item('Companions', `companion.${part}`, label, mode)));
  out.push(item('Companions', 'page.channels', 'Channels page', INFRA));
  const system: [string, string][] = [
    ['jobs', 'Jobs'],
    ['manage', 'Manage agents'],
    ['services', 'Services'],
    ['config', 'Configs'],
    ['storage', 'Storage'],
    ['cleanup', 'Cleanup'],
    ['secrets', 'Secrets'],
    ['notifications', 'Notifications'],
  ];
  out.push(...system.map(([k, label]) => item('System', `page.${k}`, label, INFRA)));
  return out;
}

export function displayFile(data: string): string {
  return join(data, 'display.json');
}

export function loadDisplay(file: string): Display {
  const s = readObject(file);
  const kept = s['items'];
  const chosen = typeof kept === 'object' && kept !== null && !Array.isArray(kept) ? kept : {};
  return { presenting: Boolean(s['presenting']), items: chosen as Record<string, string> };
}

export function saveDisplay(file: string, s: Display): void {
  writeJson(file, s);
}

export function modeOf(c: ClusterJson, key: string, s: Display): string {
  return s.items[key] ?? items(c).find((i) => i.key === key)?.default ?? 'show';
}

export function visible(c: ClusterJson, key: string, s: Display): boolean {
  if (key === 'display') return true; // always reachable by its address
  const m = modeOf(c, key, s);
  return m === 'show' || (m === 'present' && !s.presenting);
}

export function setMode(file: string, c: ClusterJson, key: string, value: unknown): void {
  if (!['show', 'present', 'hide'].includes(String(value)) || !items(c).some((i) => i.key === key)) {
    throw new Refusal('Unknown setting.');
  }
  const s = loadDisplay(file);
  s.items[key] = String(value);
  saveDisplay(file, s);
}

export function setPresenting(file: string, on: boolean): void {
  const s = loadDisplay(file);
  s.presenting = on;
  saveDisplay(file, s);
}
