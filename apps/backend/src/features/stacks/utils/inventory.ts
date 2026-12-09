// The stacks and containers the hub shows, and the network fixes Compose or Coolify recreations undo: the core
// services joined to every agent's network, each agent kept on its own network alone.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Container, Containers } from '@agentlab/core/host';
import type { Host, NetworkFixData } from '../../../entry/host/context.ts';
import { now } from '../../../utils/watch-folder.ts';
import { saveContainers } from './containers.ts';

const PROJECT = 'com.docker.compose.project';
const SERVICE = 'com.docker.compose.service';
const COOLIFY_PROJECT = 'coolify.projectName'; // Coolify's Compose project is the uuid; this label holds the name
const CHECK = 'agentlab.check'; // on the short-lived containers of scripts/check.sh and apps/web/test.sh: never a stack's

export interface Stack {
  id: string; // Compose project name
  uuid: string; // the Coolify service uuid, else ''
  file: string;
}

export function stacks(root: string): Stack[] {
  if (!existsSync(root)) return [];
  const out: Stack[] = [];
  for (const name of readdirSync(root).sort()) {
    const file = join(root, name, 'docker-compose.yml');
    if (!existsSync(file)) continue;
    let uuid = '';
    try {
      uuid = readFileSync(join(root, name, '.coolify-service-uuid'), 'utf8').trim();
    } catch {
      uuid = '';
    }
    out.push({ id: name, uuid, file });
  }
  return out;
}

export function labels(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (text ?? '').split(',')) {
    const at = part.indexOf('=');
    if (at > 0) out[part.slice(0, at)] = part.slice(at + 1);
  }
  return out;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

// containers.json rows from `docker ps` JSON lines; `extra` is [hub] extra_stacks (Compose or Coolify project names).
export function tag(
  psLines: readonly string[],
  stackList: readonly Stack[],
  extra: readonly string[] = [],
): Container[] {
  const byProject = new Map<string, string>();
  for (const s of stackList) byProject.set(s.id, s.id);
  for (const s of stackList) if (s.uuid) byProject.set(s.uuid, s.id);
  for (const p of extra) byProject.set(p, p);
  const rows: Container[] = [];
  for (const line of psLines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const c = parsed as Record<string, unknown>;
    const name = str(c['Names']) ?? '';
    const lab = labels(str(c['Labels']) ?? '');
    if (CHECK in lab) continue;
    let stack = byProject.get(lab[PROJECT] ?? '') ?? '';
    const coolifyName = lab[COOLIFY_PROJECT];
    if (!stack && coolifyName !== undefined && extra.includes(coolifyName)) stack = coolifyName;
    if (!stack && name.startsWith('coolify')) stack = 'coolify';
    rows.push({
      name,
      service: stack && stack !== 'coolify' ? (lab[SERVICE] ?? name) : name,
      stack,
      state: str(c['State']),
      status: str(c['Status']),
      image: str(c['Image']),
      created: str(c['CreatedAt']),
    });
  }
  return rows;
}

// Networks besides agentlab-<id>: the firewall only knows the agent's address there.
export function extraNetworks(networks: Iterable<string>, agentId: string): string[] {
  return [...networks].filter((n) => n !== `agentlab-${agentId}`).sort();
}

async function joined(host: Host, container: string): Promise<Record<string, unknown> | undefined> {
  const { out } = await host.run(['docker', 'inspect', '-f', '{{json .NetworkSettings.Networks}}', container]);
  try {
    const parsed = JSON.parse(out || '{}') as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

// connect: agentlab-<id> networks a core service is missing; disconnect: networks an agent was added to besides its own
export type NetworkFix = NetworkFixData;

// What is off: each running edge, gate and hub must be on every agent's network, each agent on its own only.
export async function networkFixes(host: Host, rows: readonly Container[]): Promise<NetworkFix[]> {
  const nets = host.cluster().agents.map((a) => `agentlab-${a.id}`);
  const fixes: NetworkFix[] = [];
  for (const r of rows) {
    if (r.state !== 'running') continue;
    if (r.stack === 'agentlab-core' && ['edge', 'gate', 'hub'].includes(r.service)) {
      const on = await joined(host, r.name);
      if (!on) continue;
      const connect = nets.filter((n) => !(n in on));
      if (connect.length) fixes.push({ container: r.name, service: r.service, connect, disconnect: [], agent: '' });
    } else if (r.stack.startsWith('agentlab-agent-') && r.service === 'agent') {
      const on = await joined(host, r.name);
      if (!on) continue;
      const agent = r.stack.slice('agentlab-agent-'.length);
      const disconnect = extraNetworks(Object.keys(on), agent);
      if (disconnect.length) fixes.push({ container: r.name, service: r.service, connect: [], disconnect, agent });
    }
  }
  return fixes;
}

// What Docker says when the network is already as asked: a deploy or another round got there first.
const ALREADY_JOINED = 'already exists in network';
const ALREADY_LEFT = 'is not connected to network';

// The fix itself, each change an event on the hub's feed; a network already as the fix wants it is done, anything else
// that failed throws, so its job tries again.
export async function applyFix(host: Host, fix: NetworkFix): Promise<void> {
  const failed: string[] = [];
  for (const net of fix.connect) {
    const alias = fix.service !== 'edge' ? ['--alias', fix.service] : [];
    const { code, out } = await host.run(['docker', 'network', 'connect', ...alias, net, fix.container]);
    if (code !== 0 && out.includes(ALREADY_JOINED)) continue;
    const agent = net.slice('agentlab-'.length);
    const service = fix.service.charAt(0).toUpperCase() + fix.service.slice(1);
    host.events.record(
      'network',
      `${service} reconnected to the ${agent} agent`,
      code === 0
        ? 'Restarting it drops the link to each agent; without it the agent would be unreachable.'
        : `Could not reconnect: ${out.slice(-200)}`,
      code === 0,
    );
    if (code !== 0) failed.push(`${fix.container} -> ${net}: ${out.slice(-200)}`);
  }
  for (const net of fix.disconnect) {
    const { code, out } = await host.run(['docker', 'network', 'disconnect', net, fix.container]);
    if (code !== 0 && out.includes(ALREADY_LEFT)) continue;
    host.events.record(
      'network',
      `${fix.agent} agent isolated again after a deploy`,
      code === 0
        ? `Coolify adds every container it deploys to a network of its own (${net}); taken off it, so the agent ` +
            'reaches only what its own network allows.'
        : `Could not take it off ${net}: ${out.slice(-200)}`,
      code === 0,
    );
    if (code !== 0) failed.push(`${fix.container} off ${net}: ${out.slice(-200)}`);
  }
  if (failed.length) throw new Error(failed.join('; '));
}

// containers.json, written each round.
export async function snapshot(host: Host): Promise<Containers> {
  const stackList = stacks(host.paths.compose);
  const { out } = await host.run(['docker', 'ps', '-a', '--format', '{{json .}}']);
  const rows = tag(out.split('\n'), stackList, host.cluster().hub.extra_stacks);
  const containers: Containers = { at: now(), items: rows, stacks: stackList.map((s) => ({ id: s.id, uuid: s.uuid })) };
  saveContainers(host.store, containers);
  return containers;
}

// The round's snapshot, then a job for each network fix it shows is needed.
export async function joinNetworks(host: Host): Promise<void> {
  const { items } = await snapshot(host);
  for (const fix of await networkFixes(host, items)) await host.enqueue.joinNetworks(fix);
}
