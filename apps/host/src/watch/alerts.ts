// Alerts to the admins' phones, before things die: memory pressure, a container autoheal restarted, a service down, the
// out-of-band watchdog having restarted the host. Each incident (a key: 'memory', 'autoheal:<container>', ...) runs
// its own machine, ok → pressure → alerted → clearing → recovered → ok, persisted in alerts.json; entering alerted or
// recovered writes one notice there (the hub pushes it) and a line in the activity log. One alert per incident, one
// recovery note when it clears.
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_STACK, COMPANION_STACK, displayName, type ClusterJson } from '@agentlab/cluster';
import type { AlertKind, AlertNotice, Container } from '@agentlab/contracts/host';
import { assign, setup, transition } from 'xstate';
import type { Host } from '../context.ts';
import {
  ALERT_BACKLOG_S,
  MEMORY_AVAILABLE_MIN,
  MEMORY_FULL_AVG10,
  MEMORY_SOME_AVG10,
  NOTICES_KEPT,
} from '../settings.ts';
import { now } from '../store.ts';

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

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const whose = (owner: string): string => (owner.endsWith('s') ? `${owner}'` : `${owner}'s`);
const plain = (name: string): Who => ({ name, agent: false });

// An agent as "sara (agent)", a companion by its display name, agentlab's services by name, a Coolify app by its name in
// Coolify; any other service of those stacks as its owner's ("sara's queue"); anything else keeps its container name.
export function whoIs(c: ClusterJson, container: string, seen: Seen = {}): Who {
  const labels = seen.labels ?? {};
  const stack = seen.stack || labels['coolify.resourceName'] || '';
  const service = (seen.stack ? seen.service : '') || labels[COMPOSE_SERVICE] || ''; // a row outside a stack holds its name
  const owned = (owner: string, main: boolean): Who => plain(main || !service ? owner : `${whose(owner)} ${service}`);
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
    if (notice === null || (notice === 'recover' && !KINDS[r.kind].recoveryNote)) continue;
    const text = notice === 'alert' ? r.alert : r.recovered;
    const n: AlertNotice = {
      id: randomUUID(),
      at,
      kind: r.kind,
      key: r.key,
      phase: notice === 'alert' ? 'alert' : 'recovered',
      ...text,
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

const GB = 2 ** 30;
const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`;

export interface MemoryFiles {
  pressure: string;
  meminfo: string;
}

export const MEMORY_FILES: MemoryFiles = { pressure: '/proc/pressure/memory', meminfo: '/proc/meminfo' };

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
  const avg = (line: string): number => Number(new RegExp(`^${line} avg10=([\\d.]+)`, 'm').exec(psi)?.[1] ?? 0);
  const kb = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(info)?.[1] ?? 0) * 1024;
  const total = kb('MemTotal');
  if (!total) return null;
  return { some: avg('some'), full: avg('full'), available: kb('MemAvailable'), total };
}

export function memoryReading(s: MemorySample): Reading {
  const pct = Math.round((s.available / s.total) * 100);
  const bad = s.some >= MEMORY_SOME_AVG10 || s.full >= MEMORY_FULL_AVG10 || pct < MEMORY_AVAILABLE_MIN;
  return {
    key: 'memory',
    kind: 'memory',
    event: bad ? 'bad' : 'good',
    alert: {
      title: 'Memory pressure high',
      body:
        `${pct}% available (${gb(s.available)} of ${gb(s.total)}), stalled ${Math.round(s.some)}% of the last 10 s ` +
        'for two minutes. earlyoom stops the largest runaway at 6%.',
    },
    recovered: { title: 'Memory back to normal', body: `${pct}% available (${gb(s.available)}).` },
  };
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
  await sense('memory', () => {
    const s = readMemory(memory);
    return s ? [memoryReading(s)] : [];
  });
  await sense('autoheal', () => autohealReadings(host, file, at));
  await sense('services', () =>
    servicesReadings(host.store.load('containers.json') as Snapshot | undefined, file, host.cluster(), at),
  );
  await sense('watchdog', () => watchdogReadings(host.cluster().alerts.watchdog_log, file, at));
  const notices = apply(host, file, readings, at);
  forget(file);
  host.store.dump('alerts.json', file);
  if (failed.length) throw new Error(failed.join('; '));
  return notices;
}

// The notices for the hub, oldest first.
export function notices(host: Host): AlertNotice[] {
  return load(host).notices;
}
