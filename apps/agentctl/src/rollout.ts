// Updates that break a service roll back on their own. A stack whose pinned third-party image changes (versions.json,
// moved by the dependency upgrade) is checked after its deploy: each changed service must come up (healthy, when it
// has a health check) and keep running without a restart. Otherwise the new version is held (pins.holdBack), the
// service's data folder is put back as it was before (the new version may have migrated it), and the stack is deployed
// again on the previous image. The agent image the same way, as a whole: one that doesn't build, or whose agents don't
// come up healthy, is replaced by the one before it, and the build pins that changed are held.
import { existsSync, readFileSync } from 'node:fs';
import * as channels from './channels.ts';
import type { Cluster } from './config.ts';
import type { StackKind } from './coolify.ts';
import * as deploy from './deploy.ts';
import * as health from './health.ts';
import * as images from './images.ts';
import * as pins from './pins.ts';
import * as render from './render.ts';
import { buildBlamesPins } from '@agentlab/releases';
import { announce, progress } from './steps.ts';
import { clock, Failed, type Plan, run, say, type Sleep, TimeoutExpired, warn, writeIfChanged } from './util.ts';

export const STEADY_S = 30; // a changed service must stay up this long without a restart
export const VERIFY_S = 180; // and come up (healthy, with a health check) within this
export const SNAPSHOT = '.before-update';

export interface Change {
  service: string;
  pin: pins.PinnedImage;
  from: string; // the image it ran
  to: string; // the image the new render names
  data: string | null; // its data folder, kept as it was until the new version proved itself
}

// {service: image} of a rendered compose file (two-space service keys, their four-space `image:`).
export function composeImages(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const at = /(^|\n)services:\n/.exec(text);
  if (!at) return out;
  let service = '';
  for (const line of text.slice(at.index + at[0].length).split('\n')) {
    if (line && !line.startsWith(' ')) break;
    const name = /^ {2}([\w.-]+):\s*$/.exec(line)?.[1];
    if (name) service = name;
    const image = /^ {4}image: "?([^"\s]+)"?\s*$/.exec(line)?.[1];
    if (service && image) out.set(service, image);
  }
  return out;
}

export function runningImage(cfg: Cluster, stack: string, service: string): string {
  const id = deploy.containers(cfg, stack, service, true)[0];
  if (!id) return '';
  const [rc, out] = run(['docker', 'inspect', '-f', '{{.Config.Image}}', id], { check: false });
  return rc === 0 ? out.trim() : '';
}

// The folder a pinned service keeps its state in, when it has one worth putting back.
export function dataOf(cfg: Cluster, stack: string, service: string): string | null {
  const agent = deploy.agentOf(cfg, stack);
  if (agent && service === 'files') return render.filesData(cfg, agent); // File Browser's database
  const gowa = cfg.channels.find((c) => stack === channels.stackName(c.owner) && service === `gowa-${c.id}`);
  if (gowa) return channels.sessionOf(cfg, gowa.owner, gowa.id); // GOWA's linked-device store
  if (service === 'bark') return `${cfg.data}/bark`;
  return null;
}

// The services of a stack about to move to another pinned image.
export function changes(cfg: Cluster, stack: string, text: string): Change[] {
  const out: Change[] = [];
  for (const [service, to] of composeImages(text)) {
    const pin = pins.pinOf(to);
    if (!pin) continue;
    const from = runningImage(cfg, stack, service);
    if (from && from !== to) out.push({ service, pin, from, to, data: dataOf(cfg, stack, service) });
  }
  return out;
}

function snapshot(dir: string): void {
  if (!existsSync(dir)) return;
  run(['rm', '-rf', `${dir}${SNAPSHOT}`]);
  run(['cp', '-a', '--reflink=auto', dir, `${dir}${SNAPSHOT}`]);
}

function restore(dir: string): void {
  if (!existsSync(`${dir}${SNAPSHOT}`)) return;
  run(['rm', '-rf', dir]);
  run(['mv', `${dir}${SNAPSHOT}`, dir]);
}

function drop(dir: string): void {
  run(['rm', '-rf', `${dir}${SNAPSHOT}`], { check: false });
}

function logs(cfg: Cluster, stack: string, service: string): string {
  const id = deploy.containers(cfg, stack, service, true)[0];
  return id ? run(['docker', 'logs', '--tail', '30', id], { check: false })[1] : '';
}

function restarts(cfg: Cluster, stack: string, service: string): number {
  const id = deploy.containers(cfg, stack, service, true)[0];
  if (!id) return 0;
  return Number(run(['docker', 'inspect', '-f', '{{.RestartCount}}', id], { check: false })[1].trim()) || 0;
}

// '' once every service has stayed up STEADY_S (healthy, if it has a health check); else why not.
export async function verify(
  cfg: Cluster,
  stack: string,
  services: readonly string[],
  sleep: Sleep = clock.sleep,
  now: () => number = clock.now,
): Promise<string> {
  const deadline = now() + VERIFY_S;
  await sleep(STEADY_S);
  for (;;) {
    const states = services.map((s): [string, string, string] => [s, ...health.serviceState(cfg, stack, s)]);
    const bad = states.filter(([s, st]) => !['running', 'healthy', 'starting'].includes(st) || restarts(cfg, stack, s));
    if (bad.length) {
      return bad
        .map(([s, st, detail]) => `${s} ${st}${detail ? ` (${detail})` : ''}, restarted ${restarts(cfg, stack, s)}x`)
        .join('; ');
    }
    const starting = states.filter(([, st]) => st === 'starting');
    if (!starting.length) return '';
    if (now() >= deadline) return starting.map(([s]) => `${s} still starting after ${VERIFY_S / 60} min`).join('; ');
    await sleep(10);
  }
}

// deploy.deploy, then the check above for every service whose pinned image changed; a failure rolls those back.
export async function deployStack(
  cfg: Cluster,
  stack: string,
  kind: StackKind,
  key: string | null,
  plan: Plan,
  force = false,
  sleep: Sleep = clock.sleep,
): Promise<boolean> {
  const path = deploy.composeFile(cfg, stack);
  if (plan.dry || !existsSync(path)) return deploy.deploy(cfg, stack, kind, key, plan, force);
  const text = readFileSync(path, 'utf8');
  const going = deploy.whyDeploy(cfg, stack, text, force).deploys();
  const changing = going ? changes(cfg, stack, text) : [];
  if (!changing.length) return deploy.deploy(cfg, stack, kind, key, plan, force);
  for (const c of changing) if (c.data) snapshot(c.data);
  let why: string;
  try {
    await deploy.deploy(cfg, stack, kind, key, plan, force);
    why = await verify(
      cfg,
      stack,
      changing.map((c) => c.service),
      sleep,
    );
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    why = error.message;
  }
  if (!why) {
    for (const c of changing) if (c.data) drop(c.data);
    say(`  ${stack}: ${changing.map((c) => `${c.service} ${c.to}`).join(', ')} up and steady`);
    return true;
  }
  for (const c of changing) {
    pins.holdBack(cfg, `image:${c.pin}`, c.to, c.from, 'deploy', `${why}\n${logs(cfg, stack, c.service)}`);
    for (const id of deploy.containers(cfg, stack, c.service, true)) run(['docker', 'stop', id], { check: false });
    if (c.data) restore(c.data);
  }
  const fresh = render.allFiles(cfg).get(`compose/${stack}/docker-compose.yml`);
  if (fresh) writeIfChanged(path, fresh);
  await deploy.deploy(cfg, stack, kind, key, plan, true);
  warn(
    `${stack}: ${changing.map((c) => c.to).join(', ')} did not come up (${why.slice(0, 300)}); rolled back to ` +
      `${changing.map((c) => c.from).join(', ')} and held until a newer version`,
  );
  return true;
}

// The build pins that differ from what the image before was built from, held at their new value.
export function holdBuilds(cfg: Cluster, before: Record<string, string>, check: string, log: string): string[] {
  const now = pins.builds(cfg);
  const held: string[] = [];
  for (const name of pins.BUILDS) {
    const old = before[name];
    if (!old || old === now[name]) continue;
    pins.holdBack(cfg, `build:${name}`, now[name], old, check, log);
    held.push(`${name} ${now[name]}`);
  }
  return held;
}

// Build our images not yet built from this release (the deps run's trial build proved the pins, so each builds once).
// A build that failed in a step of its own with build pins newer than the last image's holds those and builds again on
// the previous ones. Any other failure (a cancelled export, a timeout, a builder that went away) is the machine's: the
// same build runs once more, from its cache, and holds nothing. The images built.
export async function build(cfg: Cluster, plan: Plan, before: Record<string, string> | null): Promise<string[]> {
  try {
    return await images.build(cfg, plan, undefined, 'stale');
  } catch (error) {
    if (!(error instanceof Failed || error instanceof TimeoutExpired)) throw error;
    if (!buildBlamesPins(error.message)) {
      warn(`the images did not build (${error.message.slice(-200)}): not the versions' doing, building once more`);
      return await images.build(cfg, plan, undefined, 'stale');
    }
    if (!before) throw error;
    const held = holdBuilds(cfg, before, 'build', error.message);
    if (!held.length) throw error;
    warn(`the agent image did not build with ${held.join(', ')}: held, building it on the versions before`);
    return await images.build(cfg, plan, undefined, 'stale');
  }
}

function imageId(image: string): string {
  return run(['docker', 'image', 'inspect', '-f', '{{.Id}}', image], { check: false })[1].trim();
}

// Whether this run built an agent image other than the one it kept as the previous.
export function agentImageChanged(cfg: Cluster): boolean {
  const previous = imageId(images.PREVIOUS_AGENT);
  return Boolean(previous) && previous !== imageId(images.ref(cfg, 'agent'));
}

// A failed update that built a new agent image: the previous image back under the agent tag, and each agent that isn't
// healthy deployed again on it. Only agents that aren't healthy blame the image: then its changed build pins are held;
// an update that failed for another reason holds nothing. What was held, as `name version`.
export async function rollBackAgentImage(
  cfg: Cluster,
  plan: Plan,
  before: Record<string, string>,
  why: string,
): Promise<string[]> {
  run(['docker', 'tag', images.PREVIOUS_AGENT, images.ref(cfg, 'agent')]);
  const unhealthy = cfg.agents.filter((a) => !a.image && health.state(cfg, a)[0] !== 'healthy');
  if (!unhealthy.length) {
    say('  the update failed: the agent image goes back to the one before with the release (the agents were healthy)');
    return [];
  }
  const held = holdBuilds(cfg, before, 'health', why);
  for (const a of unhealthy) await deploy.deploy(cfg, `agentlab-agent-${a.id}`, 'agent', a.id, plan, true);
  warn(
    `agents did not come up on the new agent image (${unhealthy.map((a) => a.id).join(', ')}): back on the one before${held.length ? `; held ${held.join(', ')}` : ''}`,
  );
  return held;
}

// Agents and companions deploy a few at a time: each stack's wait for its containers to run is idle time, so the
// next ones start meanwhile. Its width is bounded by the memory free now and the host's memory pressure.
export const BATCH_MAX = 3;
const START_MB = 3072; // what a starting agent takes (its T3 install and chats), as the host's throttle reserves
const PRESSURE_MAX = 10; // PSI memory "some" avg10 %, the host throttle's own limit
const BATCHED: readonly StackKind[] = ['agent', 'companion'];

export function batchWidth(availableMb: number, pressure: number): number {
  if (pressure > PRESSURE_MAX) return 1;
  return Math.max(1, Math.min(BATCH_MAX, Math.floor(availableMb / START_MB)));
}

function liveWidth(): number {
  try {
    const kb = Number(/^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1]);
    const some = readFileSync('/proc/pressure/memory', 'utf8').split('\n')[0] ?? '';
    return batchWidth(kb / 1024, Number(some.split('avg10=')[1]?.split(/\s+/)[0] ?? 0));
  } catch {
    return 1; // no facts: one at a time, as before
  }
}

export type StackRow = [name: string, kind: StackKind, key: string | null];

export interface Timing {
  stack: string;
  kind: StackKind;
  from: number; // seconds into the rollout it started
  seconds: number; // how long it took
}

// The stacks in order: consecutive agents (or companions) up to `width` at a time, each through its own deployStack and
// health gate, everything else one by one. A failure lets the stacks running end, starts no more and is thrown.
export async function deployStacks(
  cfg: Cluster,
  rows: readonly StackRow[],
  plan: Plan,
  forced: (stack: string) => boolean,
  width: number = liveWidth(),
  sleep: Sleep = clock.sleep,
): Promise<Timing[]> {
  const timings: Timing[] = [];
  const begun = clock.monotonic();
  let started = 0;
  const one = async ([stack, kind, key]: StackRow): Promise<void> => {
    started += 1;
    const short = stack.replace(/^agentlab-/, '');
    announce(`deploying ${short} (${started}/${rows.length})`);
    progress({ done: timings.length, total: rows.length, item: short });
    const at = clock.monotonic();
    await deployStack(cfg, stack, kind, key, plan, forced(stack), sleep);
    timings.push({ stack, kind, from: Math.round(at - begun), seconds: Math.round(clock.monotonic() - at) });
  };
  for (let at = 0; at < rows.length;) {
    const kind = rows[at]?.[1];
    let end = at + 1;
    if (kind && BATCHED.includes(kind))
      while (end < rows.length && rows[end]?.[1] === kind && end - at < width) end += 1;
    const results = await Promise.allSettled(rows.slice(at, end).map(one));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw (failed as PromiseRejectedResult).reason;
    at = end;
  }
  return timings;
}
