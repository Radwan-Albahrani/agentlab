// Alerts to the admins' phones, before things die: memory pressure, a container autoheal restarted, a service down, the
// out-of-band watchdog having restarted the host, the disk budget or an agent's disk filling up (whose agents are also
// told in their T3). Each incident (a key: 'memory', 'autoheal:<container>', ...) runs
// its own machine, ok → pressure → alerted → clearing → recovered → ok, persisted in alerts.json; entering alerted or
// recovered writes one notice there (the hub pushes it) and a line in the activity log. One alert per incident, one
// recovery note when it clears.
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { AGENT_STACK, COMPANION_STACK, displayName, type ClusterJson } from '@agentlab/platform/cluster';
import type { AlertKind, AlertNotice, Container, Usage } from '@agentlab/core/host';
import * as disk from '@agentlab/core/storage';
import { asHostAgent, inContainer, type Cli, type Exec, type ExecOptions } from '@agentlab/t3';
import { notice } from '@agentlab/t3/host';
import { Effect } from 'effect';
import { assign, setup, transition } from 'xstate';
import type { Host } from '../context.ts';
import { container } from '../janitor/janitor.ts';
import type { Run } from '../run.ts';
import {
  ALERT_BACKLOG_S,
  MEMORY_AVAILABLE_MIN,
  MEMORY_CAPPED_AT,
  MEMORY_CAPPED_SHARE,
  MEMORY_FULL_AVG10,
  MEMORY_SOME_AVG10,
  MEMORY_STALL_MIN,
  NOTICES_KEPT,
  REARM_BELOW,
} from '../settings.ts';
import { now } from '../store.ts';
import { hostAgentFolder, sharesOf, type Share } from './storage.ts';

export type AlertState = 'ok' | 'pressure' | 'alerted' | 'clearing' | 'recovered';
export type AlertEvent = { type: 'bad'; at: number } | { type: 'good'; at: number } | { type: 'fire'; at: number };

export interface AlertContext {
  holdS: number; // bad this long before it alerts
  clearS: number; // good this long, once alerted, before it has recovered
  since: number; // when it turned bad
  clearSince: number; // when it turned good again after alerting
}

const held = ({ context, event }: { context: AlertContext; event: AlertEvent }): boolean =>
  event.at - context.since >= context.holdS;
const cleared = ({ context, event }: { context: AlertContext; event: AlertEvent }): boolean =>
  event.at - context.clearSince >= context.clearS;

export const alertMachine = setup({
  types: { context: {} as AlertContext, events: {} as AlertEvent, input: {} as { holdS: number; clearS: number } },
  actions: {
    alert: () => undefined, // a notice that the incident started
    recover: () => undefined, // a notice that it cleared
    markBad: assign({ since: ({ event }) => event.at }),
    markGood: assign({ clearSince: ({ event }) => event.at }),
  },
  guards: { held, cleared },
}).createMachine({
  id: 'host-alert',
  initial: 'ok',
  context: ({ input }) => ({ holdS: input.holdS, clearS: input.clearS, since: 0, clearSince: 0 }),
  states: {
    ok: {
      on: {
        bad: [
          { guard: ({ context }) => context.holdS === 0, target: 'alerted', actions: ['markBad', 'alert'] },
          { target: 'pressure', actions: 'markBad' },
        ],
        good: { target: 'ok' },
        fire: { target: 'alerted', actions: ['markBad', 'alert'] },
      },
    },
    pressure: {
      on: {
        bad: [{ guard: 'held', target: 'alerted', actions: 'alert' }, { target: 'pressure' }],
        good: { target: 'ok' }, // brief: never alerted
        fire: { target: 'alerted', actions: 'alert' },
      },
    },
    alerted: {
      on: {
        bad: { target: 'alerted' },
        fire: { target: 'alerted' }, // the same incident again: no second alert
        good: [
          { guard: ({ context }) => context.clearS === 0, target: 'recovered', actions: 'recover' },
          { target: 'clearing', actions: 'markGood' },
        ],
      },
    },
    clearing: {
      on: {
        bad: { target: 'alerted' },
        fire: { target: 'alerted' },
        good: [{ guard: 'cleared', target: 'recovered', actions: 'recover' }, { target: 'clearing' }],
      },
    },
    recovered: {
      on: {
        good: { target: 'ok' },
        bad: { target: 'pressure', actions: 'markBad' },
        fire: { target: 'alerted', actions: ['markBad', 'alert'] },
      },
    },
  },
});

export interface Persisted {
  value: AlertState;
  context: AlertContext;
}

export class IllegalAlertMove extends Error {}

// One event on an incident's machine: where it is now and the notice to write ('alert', 'recover' or none).
export function step(from: Persisted, event: AlertEvent): { to: Persisted; notice: 'alert' | 'recover' | null } {
  const snapshot = alertMachine.resolveState({ value: from.value, context: from.context });
  if (!snapshot.can(event)) throw new IllegalAlertMove(`host alert: ${event.type} in ${from.value}`);
  const [next, actions] = transition(alertMachine, snapshot, event);
  const names = new Set(actions.map((a) => a.type));
  const notice = names.has('alert') ? 'alert' : names.has('recover') ? 'recover' : null;
  return { to: { value: next.value, context: next.context }, notice };
}

// How long each kind waits before it alerts and before it has recovered; whether its recovery is worth a push.
export const KINDS: Readonly<Record<AlertKind, { holdS: number; clearS: number; recoveryNote: boolean }>> = {
  memory: { holdS: 120, clearS: 300, recoveryNote: true },
  autoheal: { holdS: 0, clearS: 120, recoveryNote: true },
  services: { holdS: 300, clearS: 120, recoveryNote: true },
  watchdog: { holdS: 0, clearS: 0, recoveryNote: false }, // reported once the host is back: nothing left to clear
  storage: { holdS: 0, clearS: 0, recoveryNote: true }, // a level crossed is one already: it clears REARM_BELOW under
};

export function fresh(kind: AlertKind): Persisted {
  const { holdS, clearS } = KINDS[kind];
  return { value: 'ok', context: { holdS, clearS, since: 0, clearSince: 0 } };
}

export interface Text {
  title: string;
  body: string;
}

// What a sensor saw of one incident now, with what to say if it alerts or recovers on it.
export interface Reading {
  key: string;
  kind: AlertKind;
  event: AlertEvent['type'];
  alert: Text;
  recovered: Text;
  quiet?: boolean; // its alert is not urgent, and its recovery is not worth a push
  tell?: Tell; // agents told in their T3 when it alerts
}

// A short notice for agents' T3 chats: agent ids, HOST_AGENT for the host agent.
export interface Tell {
  agents: string[];
  text: string;
}

export interface AlertsFile {
  machines: Record<string, Persisted & { kind: AlertKind }>;
  notices: AlertNotice[];
  autoheal: { offset: number };
  watchdog: { seen: number | null }; // the newest firing already reported (epoch s)
  names: Record<string, Who>; // by container, worked out when its incident started, kept while it is open
}

export function load(host: Host): AlertsFile {
  const raw = host.store.load('alerts.json') as Partial<AlertsFile> | undefined;
  return {
    machines: raw?.machines ?? {},
    notices: raw?.notices ?? [],
    autoheal: raw?.autoheal ?? { offset: 0 },
    watchdog: raw?.watchdog ?? { seen: null },
    names: raw?.names ?? {},
  };
}

// A container as the owner knows it, and whether it is an agent (its chats are what a restart touches).
export interface Who {
  name: string;
  agent: boolean;
}

export interface Seen {
  stack?: string; // containers.json's
  service?: string;
  labels?: Record<string, string>; // Docker's, while the container exists
}

const COMPOSE_SERVICE = 'com.docker.compose.service';
const CORE_SERVICES = new Set(['edge', 'gate', 'hub']);
const OWN_STACKS: Readonly<Record<string, string>> = { 'agentlab-docket': 'docket', 'agentlab-bark': 'bark' };
const CHANNELS_STACK = 'agentlab-channels-';
const SERVICE_NAMES: Readonly<Record<string, string>> = { files: 'File Browser' };

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const whose = (owner: string): string => (owner.endsWith('s') ? `${owner}'` : `${owner}'s`);
const plain = (name: string): Who => ({ name, agent: false });

// An agent as "sara (agent)", a companion by its display name, agentlab's services by name, a Coolify app by its name in
// Coolify; any other service of those stacks as its owner's ("sara's queue"); anything else keeps its container name.
export function whoIs(c: ClusterJson, container: string, seen: Seen = {}): Who {
  const labels = seen.labels ?? {};
  const stack = seen.stack || labels['coolify.resourceName'] || '';
  const service = (seen.stack ? seen.service : '') || labels[COMPOSE_SERVICE] || ''; // a row outside a stack holds its name
  const owned = (owner: string, main: boolean): Who =>
    plain(main || !service ? owner : `${whose(owner)} ${SERVICE_NAMES[service] ?? service}`);
  if (stack.startsWith(AGENT_STACK)) {
    const id = stack.slice(AGENT_STACK.length);
    return service === 'agent' ? { name: `${id} (agent)`, agent: true } : owned(id, false);
  }
  if (stack.startsWith(COMPANION_STACK)) {
    const name = displayName(c, stack.slice(COMPANION_STACK.length));
    return service === 'companion' ? plain(`${name} (companion)`) : owned(name, false);
  }
  if (stack === 'agentlab-core') return CORE_SERVICES.has(service) ? plain(capital(service)) : owned('Core', false);
  if (stack.startsWith(CHANNELS_STACK)) return owned('Channels', service === 'channels');
  const own = OWN_STACKS[stack];
  if (own) return owned(capital(own), service === own);
  if (stack === 'coolify') return plain(container === 'coolify' ? 'Coolify' : container);
  const coolify = labels['coolify.type'] === 'service' ? labels['coolify.serviceName'] : labels['coolify.resourceName'];
  if (coolify) return plain(capital(coolify));
  if (stack && service) return plain(capital(service)); // one of hub.extra_stacks, seen without its labels
  return plain(container);
}

async function labelsOf(host: Host, container: string): Promise<Record<string, string>> {
  const { code, out } = await host.run(['docker', 'inspect', '-f', '{{json .Config.Labels}}', container]);
  if (code !== 0) return {};
  try {
    const parsed = JSON.parse(out) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

interface Snapshot {
  at: number;
  items: Container[];
}

// The name kept for a container, else worked out now from the containers.json row and its labels, and kept.
async function named(host: Host, file: AlertsFile, container: string): Promise<Who> {
  const kept = file.names[container];
  if (kept) return kept;
  const snapshot = host.store.load('containers.json') as Snapshot | undefined;
  const row = snapshot?.items.find((r) => r.name === container);
  const seen = { stack: row?.stack ?? '', service: row?.service ?? '', labels: await labelsOf(host, container) };
  const who = whoIs(host.cluster(), container, seen);
  file.names[container] = who;
  return who;
}

// Names of containers whose incidents have all closed are dropped.
function forget(file: AlertsFile): void {
  const open = new Set(Object.keys(file.machines).map((k) => k.slice(k.indexOf(':') + 1)));
  for (const container of Object.keys(file.names)) if (!open.has(container)) delete file.names[container];
}

const AFFECTED = ' Chats in progress may need a nudge.';
const affected = (who: Who): string => (who.agent ? AFFECTED : '');

// Feeds the readings to their machines; an incident back at ok is forgotten. The notices it wrote.
export function apply(host: Host, file: AlertsFile, readings: readonly Reading[], at = now()): AlertNotice[] {
  const out: AlertNotice[] = [];
  for (const r of readings) {
    const from = file.machines[r.key] ?? { ...fresh(r.kind), kind: r.kind };
    const { to, notice } = step(from, { type: r.event, at });
    if (to.value === 'ok') delete file.machines[r.key];
    else file.machines[r.key] = { ...to, kind: r.kind };
    if (notice === null || (notice === 'recover' && (!KINDS[r.kind].recoveryNote || r.quiet))) continue;
    const text = notice === 'alert' ? r.alert : r.recovered;
    const n: AlertNotice = {
      id: randomUUID(),
      at,
      kind: r.kind,
      key: r.key,
      phase: notice === 'alert' ? 'alert' : 'recovered',
      ...text,
      ...(r.quiet ? { quiet: true } : {}),
    };
    out.push(n);
    host.store.event('alert', text.title, text.body, notice !== 'alert');
  }
  file.notices = [...file.notices, ...out].slice(-NOTICES_KEPT);
  return out;
}

// Keys of a kind whose incident is still open: a sensor reports on each, seen or not.
function open(file: AlertsFile, kind: AlertKind): string[] {
  return Object.entries(file.machines)
    .filter(([, m]) => m.kind === kind)
    .map(([k]) => k);
}

const MB = 2 ** 20;
const GB = 2 ** 30;
const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`;
const size = (bytes: number): string => (bytes >= GB ? gb(bytes) : `${Math.round(bytes / MB)} MB`);

export interface MemoryFiles {
  pressure: string;
  meminfo: string;
  cgroup: string; // the cgroup v2 tree, whose memory.pressure says who is stalling
}

export const MEMORY_FILES: MemoryFiles = {
  pressure: '/proc/pressure/memory',
  meminfo: '/proc/meminfo',
  cgroup: '/sys/fs/cgroup',
};

const avg10 = (psi: string, line: 'some' | 'full'): number =>
  Number(new RegExp(`^${line} avg10=([\\d.]+)`, 'm').exec(psi)?.[1] ?? 0);

export interface MemorySample {
  some: number; // PSI avg10, %
  full: number;
  available: number; // bytes
  total: number;
}

export function readMemory(files: MemoryFiles = MEMORY_FILES): MemorySample | null {
  let psi = '';
  let info: string;
  try {
    info = readFileSync(files.meminfo, 'utf8');
  } catch {
    return null;
  }
  try {
    psi = readFileSync(files.pressure, 'utf8');
  } catch {
    psi = ''; // a kernel without PSI: available memory alone decides
  }
  const kb = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(info)?.[1] ?? 0) * 1024;
  const total = kb('MemTotal');
  if (!total) return null;
  return { some: avg10(psi, 'some'), full: avg10(psi, 'full'), available: kb('MemAvailable'), total };
}

// A cgroup at its own limit: memory.max nearly reached, or above memory.high.
export interface Limited {
  path: string; // under the tree's root: system.slice/docker-<id>.scope
  current: number;
  limit: number;
}

// A leaf cgroup's memory stall, and the cgroup (itself or a parent) whose own limit holds it back, if any.
export interface Stall {
  path: string;
  some: number;
  full: number;
  cap: Limited | null;
}

const CGROUP_DEPTH = 6;

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function readBytes(path: string): number | null {
  const text = readText(path)?.trim();
  return text && /^\d+$/.test(text) ? Number(text) : null; // 'max' or missing: no limit
}

function limited(dir: string, path: string): Limited | null {
  const current = readBytes(join(dir, 'memory.current'));
  if (current === null) return null;
  const max = readBytes(join(dir, 'memory.max'));
  if (max !== null && current >= max * MEMORY_CAPPED_AT) return { path, current, limit: max };
  const high = readBytes(join(dir, 'memory.high'));
  if (high !== null && current > high) return { path, current, limit: high };
  return null;
}

// Every leaf cgroup's stall: a parent's memory.pressure already counts its children's.
export function readStalls(root: string): Stall[] {
  const out: Stall[] = [];
  const walk = (path: string, above: Limited | null, depth: number): void => {
    const dir = join(root, path);
    let children: string[];
    try {
      children = readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return;
    }
    const cap = (path ? limited(dir, path) : null) ?? above;
    if (children.length && depth < CGROUP_DEPTH) {
      for (const c of children) walk(path ? `${path}/${c}` : c, cap, depth + 1);
      return;
    }
    const psi = path ? readText(join(dir, 'memory.pressure')) : null;
    if (psi !== null) out.push({ path, some: avg10(psi, 'some'), full: avg10(psi, 'full'), cap });
  };
  walk('', null, 0);
  return out;
}

// Whether the stall is mostly cgroups reclaiming against their own limit, which the host-wide PSI counts too.
export function capped(stalls: readonly Stall[]): boolean {
  const sum = (list: readonly Stall[]): number => list.reduce((n, s) => n + s.some, 0);
  const atLimit = sum(stalls.filter((s) => s.cap));
  return atLimit >= MEMORY_STALL_MIN && atLimit >= sum(stalls) * MEMORY_CAPPED_SHARE;
}

export interface Stalling {
  explained: boolean; // by cgroups at their own limit
  top: string[]; // the most stalled cgroups, named, with their share
}

const UNKNOWN: Stalling = { explained: false, top: [] };

export function memoryReading(s: MemorySample, stalling: Stalling = UNKNOWN): Reading {
  const pct = Math.round((s.available / s.total) * 100);
  const stalled = s.some >= MEMORY_SOME_AVG10 || s.full >= MEMORY_FULL_AVG10;
  const bad = pct < MEMORY_AVAILABLE_MIN || (stalled && !stalling.explained);
  const most = stalling.top.length ? ` Most stalled: ${stalling.top.join(', ')}.` : '';
  return {
    key: 'memory',
    kind: 'memory',
    event: bad ? 'bad' : 'good',
    alert: {
      title: 'Memory pressure high',
      body:
        `${pct}% available (${gb(s.available)} of ${gb(s.total)}), stalled ${Math.round(s.some)}% of the last 10 s ` +
        `for two minutes.${most} earlyoom stops the largest runaway if free memory falls to 6%.`,
    },
    recovered: { title: 'Memory back to normal', body: `${pct}% available (${gb(s.available)}).` },
  };
}

export function cappedReading(key: string, who: Who, cap: Limited | null): Reading {
  const limit = cap ? `${size(cap.limit)} ` : '';
  return {
    key,
    kind: 'memory',
    event: cap ? 'bad' : 'good',
    alert: {
      title: `${who.name} is at its ${limit}memory limit`,
      body: 'It slows down while it frees memory, but nothing else is affected.',
    },
    recovered: { title: `${who.name} is back under its memory limit`, body: '' },
    quiet: true,
  };
}

const DOCKER_SCOPE = /(?:^|\/)docker-([0-9a-f]{12,})\.scope$/;

// A cgroup's incident name and who it is: a container by its name, a unit by its own.
async function cgroupWho(host: Host, file: AlertsFile, path: string): Promise<[string, Who]> {
  const id = DOCKER_SCOPE.exec(path)?.[1];
  if (id) {
    const { code, out } = await host.run(['docker', 'inspect', '-f', '{{.Name}}', id]);
    const container = out.trim().replace(/^\//, '');
    if (code === 0 && container) return [container, await named(host, file, container)];
  }
  const unit = basename(path).replace(/\.(service|scope|slice)$/, '');
  return [unit, plain(unit)];
}

// The host's memory, and when it stalls, who is stalling: cgroups at their own limit get a calm notice each, and the
// host alert stays for what they do not explain or for low available memory.
export async function memoryReadings(host: Host, file: AlertsFile, files = MEMORY_FILES): Promise<Reading[]> {
  const s = readMemory(files);
  if (!s) return [];
  const stalled = s.some >= MEMORY_SOME_AVG10 || s.full >= MEMORY_FULL_AVG10;
  const stalls = stalled ? readStalls(files.cgroup) : [];
  const out: Reading[] = [];
  const caps = new Map<string, Limited>();
  for (const st of stalls) if (st.cap && st.some >= MEMORY_STALL_MIN) caps.set(st.cap.path, st.cap);
  const seen = new Set<string>();
  for (const cap of caps.values()) {
    const [name, who] = await cgroupWho(host, file, cap.path);
    seen.add(`memory:${name}`);
    out.push(cappedReading(`memory:${name}`, who, cap));
  }
  for (const key of open(file, 'memory')) {
    if (key === 'memory' || seen.has(key)) continue;
    const name = key.slice('memory:'.length);
    out.push(cappedReading(key, file.names[name] ?? plain(name), null));
  }
  const top: string[] = [];
  for (const st of [...stalls].sort((a, b) => b.some - a.some).slice(0, 3)) {
    if (st.some < MEMORY_STALL_MIN) break;
    top.push(`${(await cgroupWho(host, file, st.path))[1].name} (${Math.round(st.some)}%)`);
  }
  return [memoryReading(s, { explained: capped(stalls), top }), ...out];
}

export function autohealLog(host: Host): string {
  return join(host.paths.watch, 'autoheal.jsonl');
}

interface Restart {
  at: number;
  container: string;
  streak: number;
  ok: boolean;
}

// New lines of the autoheal script's log since `offset`; the offset to read from next time.
export function newRestarts(path: string, offset: number): [Restart[], number] {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return [[], 0];
  }
  const from = size < offset ? 0 : offset; // the log was trimmed or replaced
  if (size === from) return [[], from];
  const fd = openSync(path, 'r');
  const buf = Buffer.alloc(size - from);
  try {
    readSync(fd, buf, 0, buf.length, from);
  } finally {
    closeSync(fd);
  }
  const text = buf.toString('utf8');
  const end = text.lastIndexOf('\n') + 1; // a line still being written waits for the next look
  const out: Restart[] = [];
  for (const line of text.slice(0, end).split('\n')) {
    try {
      const r = JSON.parse(line) as Partial<Restart>;
      if (typeof r.container === 'string' && typeof r.at === 'number') {
        out.push({ at: r.at, container: r.container, streak: Number(r.streak) || 0, ok: r.ok !== false });
      }
    } catch {
      continue;
    }
  }
  return [out, from + Buffer.byteLength(text.slice(0, end))];
}

// A container's health as Docker has it now: up (healthy, or running with no health check), down, or still starting.
export async function containerHealth(host: Host, name: string): Promise<'up' | 'down' | 'starting' | 'gone'> {
  const { code, out } = await host.run([
    'docker',
    'inspect',
    '-f',
    '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}',
    name,
  ]);
  if (code !== 0) return 'gone';
  const [status, health] = out.trim().split(/\s+/);
  if (status !== 'running') return status === 'restarting' || status === 'created' ? 'starting' : 'down';
  if (health === 'starting') return 'starting';
  return health === 'unhealthy' ? 'down' : 'up';
}

export async function autohealReadings(host: Host, file: AlertsFile, at = now()): Promise<Reading[]> {
  const [restarts, offset] = newRestarts(autohealLog(host), file.autoheal.offset);
  file.autoheal.offset = offset;
  const texts = (who: Who, r?: Restart): Pick<Reading, 'alert' | 'recovered'> => {
    const failed = `Its health check failed ${r?.streak ? `${r.streak} times in a row` : 'over and over'}`;
    const alert =
      r === undefined
        ? { title: `${who.name} is unhealthy again`, body: 'Its health check is failing again after the restart.' }
        : r.ok
          ? { title: `${who.name} restarted by autoheal`, body: `${failed}, so it was restarted.` }
          : { title: `${who.name} is unhealthy and would not restart`, body: `${failed}, and restarting it failed.` };
    return {
      alert: { title: alert.title, body: alert.body + affected(who) },
      recovered: { title: `${who.name} is healthy again`, body: 'It came back after the restart.' },
    };
  };
  const out: Reading[] = [];
  const fired = new Set<string>();
  for (const r of restarts) {
    if (at - r.at > ALERT_BACKLOG_S) continue;
    const key = `autoheal:${r.container}`;
    fired.add(key);
    out.push({ key, kind: 'autoheal', event: 'fire', ...texts(await named(host, file, r.container), r) });
  }
  for (const key of open(file, 'autoheal')) {
    if (fired.has(key)) continue;
    const name = key.slice('autoheal:'.length);
    const health = await containerHealth(host, name);
    if (health === 'starting') continue;
    const event = health === 'down' ? 'bad' : 'good';
    out.push({ key, kind: 'autoheal', event, ...texts(await named(host, file, name)) });
  }
  return out;
}

const CLEAN_STOP = new Set([0, 137, 143]); // exited on its own, or stopped (SIGKILL/SIGTERM) on purpose

const exitCode = (c: Container): number => Number(/^Exited \((\d+)\)/.exec(c.status ?? '')?.[1] ?? 0);

// Down: restarting over and over, dead, or (one of agentlab's own stacks, which all restart unless stopped) exited
// with an error. A container stopped on purpose, or a one-off that finished, is not down.
export function down(c: Container): boolean {
  if (c.state === 'restarting' || c.state === 'dead') return true;
  if (c.state !== 'exited' || !c.stack.startsWith('agentlab-')) return false;
  return !CLEAN_STOP.has(exitCode(c));
}

const SNAPSHOT_STALE_S = 300;

function whatHappened(c: Container): string {
  if (c.state === 'restarting') return 'It has kept crashing and restarting for five minutes.';
  if (c.state === 'exited') return `It stopped with an error (exit ${exitCode(c)}) and has been down for five minutes.`;
  return 'It has not been running for five minutes.';
}

// Containers of the stacks the hub shows, named from their containers.json row (labels are not needed there); a
// container removed while down keeps the name it was given.
export function servicesReadings(
  snapshot: Snapshot | undefined,
  file: AlertsFile,
  cluster: ClusterJson,
  at = now(),
): Reading[] {
  if (!snapshot || at - snapshot.at > SNAPSHOT_STALE_S) return []; // the watcher's look is old: say nothing
  const texts = (who: Who, c?: Container): Pick<Reading, 'alert' | 'recovered'> => ({
    alert: {
      title: `${who.name} is down`,
      body: (c ? whatHappened(c) : 'It is not running.') + affected(who),
    },
    recovered: { title: `${who.name} is back`, body: c ? 'It is running again.' : 'It was removed.' },
  });
  const out: Reading[] = [];
  const seen = new Set<string>();
  for (const c of snapshot.items) {
    if (!c.stack) continue; // not a stack the hub knows
    const key = `services:${c.name}`;
    seen.add(key);
    const isDown = down(c);
    if (!isDown && !file.machines[key]) continue;
    file.names[c.name] ??= whoIs(cluster, c.name, { stack: c.stack, service: c.service });
    const who = file.names[c.name] ?? plain(c.name);
    out.push({ key, kind: 'services', event: isDown ? 'bad' : 'good', ...texts(who, c) });
  }
  for (const key of open(file, 'services')) {
    if (seen.has(key)) continue;
    const name = key.slice('services:'.length);
    out.push({ key, kind: 'services', event: 'good', ...texts(file.names[name] ?? plain(name)) }); // removed
  }
  return out;
}

// The Windows watchdog's watchdog.jsonl: {"at": "<UTC ISO>", "kind": "watchdog", "action": "restart", "reason": "WSL did
// not answer 3 probes in a row (about 6 minutes): ..."}; only restarts are firings, a half-written line is skipped.
const MINUTES = /about (\d+) minutes/;

export interface Firing {
  at: number;
  minutes: number | null;
}

export function firings(text: string): Firing[] {
  const out: Firing[] = [];
  for (const line of text.split(/\r?\n/)) {
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof e !== 'object' || e === null) continue;
    const { kind, action, at, reason } = e as Record<string, unknown>;
    if (kind !== 'watchdog' || action !== 'restart' || typeof at !== 'string') continue;
    const when = new Date(at).getTime() / 1000;
    const m = typeof reason === 'string' ? MINUTES.exec(reason) : null;
    if (Number.isFinite(when)) out.push({ at: when, minutes: m ? Number(m[1]) : null });
  }
  return out;
}

function tail(path: string, bytes = 64 * 1024): string | null {
  try {
    const size = statSync(path).size;
    const fd = openSync(path, 'r');
    try {
      const len = Math.min(size, bytes);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

const clock = (at: number): string =>
  new Date(at * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

export function watchdogReadings(path: string, file: AlertsFile, at = now()): Reading[] {
  const seen = file.watchdog.seen ?? at - ALERT_BACKLOG_S;
  const text = path ? tail(path) : null;
  const fresh = (text === null ? [] : firings(text)).filter((f) => f.at > seen);
  const last = fresh.at(-1);
  if (last) file.watchdog.seen = last.at;
  else file.watchdog.seen ??= seen;
  const texts = {
    alert: {
      title: 'The host froze and was restarted',
      body:
        `It stopped answering for about ${last?.minutes ?? '?'} minutes; the watchdog restarted it at ` +
        `${last ? clock(last.at) : '?'}${fresh.length > 1 ? ` (${fresh.length} times since the last report)` : ''}. ` +
        'Everything is back up.',
    },
    recovered: { title: 'The host is back', body: '' },
  };
  if (last) return [{ key: 'watchdog', kind: 'watchdog', event: 'fire', ...texts }];
  return file.machines['watchdog'] ? [{ key: 'watchdog', kind: 'watchdog', event: 'good', ...texts }] : [];
}

export const HOST_AGENT = 'host agent'; // the host agent among the agents told (an agent's id has no space)
const FREE = 'Free space (sudo agentctl storage clean) or raise [storage] budget.';
const KEEP_SMALL = 'Keep new files small, and remove build outputs and downloads you made that are no longer needed.';

type Said = Pick<Reading, 'alert' | 'recovered' | 'tell'>;

// 'bad' from `level` %, and while its incident is open, until REARM_BELOW points under it.
function past(file: AlertsFile, key: string, pct: number, level: number): AlertEvent['type'] {
  if (pct >= level) return 'bad';
  return file.machines[key] && pct >= level - REARM_BELOW ? 'bad' : 'good';
}

// A subject's two incidents: one from WARN_AT %, one from BLOCK_AT % whose clearing is quiet (the first says it).
function levels(file: AlertsFile, key: string, pct: number, warn: Said, block: Omit<Said, 'recovered'>): Reading[] {
  const blockKey = `${key}:block`;
  const blocked = past(file, blockKey, pct, disk.BLOCK_AT);
  return [
    { key, kind: 'storage', event: past(file, key, pct, disk.WARN_AT), ...warn },
    {
      key: blockKey,
      kind: 'storage',
      event: blocked,
      ...block,
      recovered: warn.recovered,
      ...(blocked === 'good' ? { quiet: true } : {}),
    },
  ];
}

// A subject that crosses both levels in one look gets the BLOCK_AT alert alone.
function oneCrossing(file: AlertsFile, notices: AlertNotice[]): AlertNotice[] {
  const alerted = new Set(notices.filter((n) => n.phase === 'alert').map((n) => n.key));
  const drop = new Set(notices.filter((n) => n.phase === 'alert' && alerted.has(`${n.key}:block`)).map((n) => n.id));
  file.notices = file.notices.filter((n) => !drop.has(n.id));
  return notices.filter((n) => !drop.has(n.id));
}

// The WSL disk filling (the pool's image, Docker's store and the OS share it): the same two levels as the budget.
export function wslReadings(d: disk.Disk, file: AlertsFile, agents: string[]): Reading[] {
  const pct = Math.round(d.pct);
  const left = `The WSL disk has ${disk.gb(d.free)} free of ${disk.gb(d.size)}.`;
  const why = 'Docker images and logs outside the pool fill it too.';
  return levels(
    file,
    'storage:wsl',
    d.pct,
    {
      alert: {
        title: `WSL disk ${pct}% full`,
        body: `${left} ${why} At ${disk.BLOCK_AT}% (or under ${disk.gb(disk.BLOCK_FREE)} free) new builds and heavy jobs are blocked. ${FREE}`,
      },
      recovered: { title: `WSL disk back to ${pct}%`, body: left },
      tell: {
        agents,
        text:
          `Notice from agentlab: the machine's disk is ${pct}% full. ${KEEP_SMALL} Past ${disk.BLOCK_AT}% new builds, ` +
          'installs and test runs are refused until space is freed.',
      },
    },
    {
      alert: {
        title: `WSL disk ${pct}% full: new builds blocked`,
        body: `${left} New builds and heavy jobs are blocked until space is freed. ${why} ${FREE}`,
      },
      tell: {
        agents,
        text:
          `Notice from agentlab: the machine's disk is ${pct}% full, so new builds, installs and test runs are ` +
          `refused until space is freed. ${KEEP_SMALL}`,
      },
    },
  );
}

export function budgetReadings(b: disk.Budget, file: AlertsFile, agents: string[]): Reading[] {
  const pct = Math.round(b.pct);
  const used = `agentlab uses ${disk.gb(b.used)} of its ${disk.gb(b.budget)} disk budget (${b.pct}%).`;
  const largest = `Largest: ${disk.largest(b)}.`;
  return levels(
    file,
    'storage:budget',
    b.pct,
    {
      alert: {
        title: `Disk budget ${pct}% used`,
        body: `${used} ${largest} At ${disk.BLOCK_AT}% new builds and heavy jobs are blocked. ${FREE}`,
      },
      recovered: { title: `Disk budget back to ${pct}%`, body: used },
      tell: {
        agents,
        text:
          `Notice from agentlab: the machine's disk budget is ${b.pct}% used. ${KEEP_SMALL} At ${disk.BLOCK_AT}% ` +
          'new builds, installs and test runs are refused until space is freed.',
      },
    },
    {
      alert: {
        title: `Disk budget ${pct}% used: new builds blocked`,
        body: `${used} New builds and heavy jobs are blocked until space is freed. ${largest} ${FREE}`,
      },
      tell: {
        agents,
        text:
          `Notice from agentlab: the machine's disk budget is ${b.pct}% used, so new builds, installs and test runs ` +
          `are refused until space is freed. ${KEEP_SMALL}`,
      },
    },
  );
}

// The deepest big folders of these agents in the last breakdown, largest first: "sara home/.cache 12 GB".
export function fills(scan: Usage['scan'], agents: readonly string[], n = 3): string {
  const rows = (scan?.items ?? []).filter((r) => agents.includes(r.agent));
  const inside = (r: (typeof rows)[number]): boolean =>
    rows.some((o) => o !== r && o.agent === r.agent && (r.path === '' || o.path.startsWith(`${r.path}/`)));
  return rows
    .filter((r) => !inside(r))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, n)
    .map((r) => `${r.agent} ${r.path || 'folder'} ${disk.gb(r.bytes)}`)
    .join(', ');
}

// An agent's share (the agents' part of the budget on a shared pool, its owner's own disk otherwise).
export function shareReadings(s: Share, scan: Usage['scan'], file: AlertsFile): Reading[] {
  const pct = Math.round((100 * s.used) / s.size);
  const left = disk.gb(Math.max(0, s.size - s.used));
  const most = fills(scan, s.agents);
  const what = `${most ? ` Most of it: ${most}.` : ''} Agents on it: ${s.agents.join(', ')}.`;
  return levels(
    file,
    `storage:${s.key}`,
    (100 * s.used) / s.size,
    {
      alert: { title: `${s.label} is ${pct}% full`, body: `${left} left.${what}` },
      recovered: { title: `${s.label} back to ${pct}%`, body: `${left} free.` },
      tell: {
        agents: s.agents,
        text: `Notice from agentlab: this agent's storage is ${pct}% full (${left} left). ${KEEP_SMALL}`,
      },
    },
    {
      alert: {
        title: `${s.label} is ${pct}% full: new builds blocked`,
        body: `Only ${left} left. New builds and heavy jobs of its agents are blocked until space is freed.${what}`,
      },
      tell: {
        agents: s.agents,
        text:
          `Notice from agentlab: this agent's storage is ${pct}% full (${left} left), so new builds, installs and ` +
          `test runs are refused until space is freed. ${KEEP_SMALL}`,
      },
    },
  );
}

// The disk budget (every agent's, the host agent's too) and each agent's share, from usage.json while it is fresh.
export function storageReadings(
  usage: Partial<Usage> | undefined,
  file: AlertsFile,
  cluster: ClusterJson,
  hostAgent: boolean,
  at = now(),
): Reading[] {
  const out: Reading[] = [];
  const b = usage?.budget;
  if (b && at - b.at <= disk.STALE_S) {
    const everyone = cluster.agents.filter((a) => a.id && a.path).map((a) => a.id);
    const told = hostAgent ? [...everyone, HOST_AGENT] : everyone;
    out.push(...budgetReadings(b, file, told));
    if (b.wsl) out.push(...wslReadings(b.wsl, file, told));
  }
  const shares = sharesOf(usage, cluster, at);
  if (!shares.length) return out; // nothing fresh to say about them: open incidents wait
  const seen = new Set<string>();
  for (const s of shares) {
    seen.add(`storage:${s.key}`).add(`storage:${s.key}:block`);
    out.push(...shareReadings(s, usage?.scan, file));
  }
  const gone = { title: '', body: '' };
  for (const key of open(file, 'storage')) {
    if (seen.has(key) || key.startsWith('storage:budget') || key.startsWith('storage:wsl')) continue;
    out.push({ key, kind: 'storage', event: 'good', alert: gone, recovered: gone, quiet: true }); // its disk is gone
  }
  return out;
}

// T3's CLI on the host's runner: stdout and stderr together, a timeout as exit 124.
export function t3Exec(run: Run): (argv: string[], opts?: ExecOptions) => Promise<Exec> {
  return async (argv, opts = {}) => {
    const env = opts.env
      ? Object.fromEntries(Object.entries(opts.env).filter((e): e is [string, string] => e[1] !== undefined))
      : undefined;
    const r = await run(argv, {
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.input === undefined ? {} : { stdin: opts.input }),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(env ? { env } : {}),
    });
    return { code: r.out.startsWith('TimeoutExpired') ? 124 : r.code, stdout: r.out, stderr: '' };
  };
}

// How to reach an agent's T3 from here and where its T3 home is on the host; undefined while it isn't running.
async function reachOf(host: Host, id: string, exec: Cli['exec']): Promise<{ cli: Cli; home: string } | undefined> {
  if (id === HOST_AGENT) {
    const folder = hostAgentFolder(host);
    if (!folder) return undefined;
    const home = join(folder, 'home');
    // its HOME and PATH, as agentctl runs its T3
    const path = `${home}/.local/bin:${home}/.bun/bin:${folder}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
    return { cli: asHostAgent(home, home, path, exec), home: join(home, '.t3') };
  }
  const agent = host.cluster().agents.find((a) => a.id === id);
  const cid = agent ? await container(host, id) : undefined;
  return agent && cid
    ? { cli: inContainer(cid, '/workspace', exec), home: join(agent.path, 'home', '.t3') }
    : undefined;
}

// The notice in each agent's most recently active T3 chat; one T3 refused is a line in the activity log.
export async function tellAgents(host: Host, tell: Tell): Promise<void> {
  const exec = t3Exec(host.run);
  for (const id of tell.agents) {
    const reach = await reachOf(host, id, exec);
    if (!reach) continue;
    const why = await Effect.runPromise(
      notice(reach.cli, reach.home, tell.text).pipe(
        Effect.as(''),
        Effect.catch((e) => Effect.succeed(e.why)),
      ),
    );
    if (why) host.store.event('alert', `Could not tell ${id} in T3`, why, false);
  }
}

// One look: every sensor's readings through their machines, the file saved. A sensor that throws is skipped (the
// loop's guard logs it) only after the others ran.
export async function check(host: Host, memory: MemoryFiles = MEMORY_FILES, at = now()): Promise<AlertNotice[]> {
  const file = load(host);
  const readings: Reading[] = [];
  const failed: string[] = [];
  const sense = async (name: string, read: () => Reading[] | Promise<Reading[]>): Promise<void> => {
    try {
      readings.push(...(await read()));
    } catch (error) {
      failed.push(`${name}: ${(error as Error).message}`);
    }
  };
  await sense('memory', () => memoryReadings(host, file, memory));
  await sense('autoheal', () => autohealReadings(host, file, at));
  await sense('services', () =>
    servicesReadings(host.store.load('containers.json') as Snapshot | undefined, file, host.cluster(), at),
  );
  await sense('watchdog', () => watchdogReadings(host.cluster().alerts.watchdog_log, file, at));
  await sense('storage', () =>
    storageReadings(
      host.store.load('usage.json') as Partial<Usage> | undefined,
      file,
      host.cluster(),
      hostAgentFolder(host) !== '',
      at,
    ),
  );
  const notices = oneCrossing(file, apply(host, file, readings, at));
  forget(file);
  host.store.dump('alerts.json', file);
  for (const n of notices) {
    const tell = n.phase === 'alert' ? readings.find((r) => r.key === n.key)?.tell : undefined;
    if (tell) await tellAgents(host, tell);
  }
  if (failed.length) throw new Error(failed.join('; '));
  return notices;
}

// The notices for the hub, oldest first.
export function notices(host: Host): AlertNotice[] {
  return load(host).notices;
}
