// Networks and stack deploys (plain Compose or Coolify).
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CallError, type Call, type Input, type Output } from '@agentlab/core';
import { KEY_HEADER } from '@agentlab/core/accounts';
import { runtime } from '@agentlab/core/runtime';
import { answer, curl } from '@agentlab/platform/rpc/curl';
import * as channels from './channels.ts';
import * as coolify from './coolify.ts';
import type { StackKind } from './coolify.ts';
import type { AgentCfg, Cluster } from '../../../utils/config.ts';
import * as images from './images.ts';
import * as render from './render.ts';
import {
  clock,
  Failed,
  isDir,
  isFile,
  isObject,
  readText,
  run,
  say,
  str,
  TimeoutExpired,
  warn,
  type Plan,
  type Sleep,
} from '../../../utils/util.ts';

export const LABEL = 'io.agentlab.cluster';

// One row of `docker ps` for a stack; state and status are Docker's own words.
export interface ContainerRow {
  name: string;
  state: string;
  status: string;
  service: string;
  rendered: string;
}

export function rendered(cfg: Cluster, ...parts: string[]): string {
  return join(cfg.data, 'rendered', ...parts);
}

export function stackFolder(cfg: Cluster, stack: string): string {
  return rendered(cfg, 'compose', stack);
}

export function composeFile(cfg: Cluster, stack: string): string {
  return join(stackFolder(cfg, stack), 'docker-compose.yml');
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function marker(cfg: Cluster, stack: string): string {
  return join(stackFolder(cfg, stack), '.deployed');
}

export function changedSinceDeploy(cfg: Cluster, stack: string, text: string): boolean {
  const seen = readText(marker(cfg, stack));
  return seen === undefined || seen.trim() !== digest(text);
}

export function markDeployed(cfg: Cluster, stack: string, text: string): void {
  writeFileSync(marker(cfg, stack), digest(text));
}

// [network, bridge interface, subnet]: the edge's, Docket's, the published hub port's and one per agent.
export function networks(cfg: Cluster): [string, string, string][] {
  return [
    [render.EDGE_NETWORK, render.EDGE_BRIDGE, render.EDGE_SUBNET],
    [render.DOCKET_NETWORK, render.DOCKET_BRIDGE, render.DOCKET_SUBNET],
    ...(cfg.hub.publish
      ? [
          [render.HUB_PUBLISHED_NETWORK, render.HUB_PUBLISHED_BRIDGE, render.HUB_PUBLISHED_SUBNET] as [
            string,
            string,
            string,
          ],
        ]
      : []),
    ...cfg.agents.map((a): [string, string, string] => [render.network(a.id), render.bridge(a.id), a.subnet]),
  ];
}

// Fixed subnets (the firewall names each agent's address); the agent is always .2.
export async function ensureNetworks(cfg: Cluster, plan: Plan): Promise<void> {
  for (const [name, bridge, subnet] of networks(cfg)) {
    const [rc, out] = run(['docker', 'network', 'inspect', '-f', '{{range .IPAM.Config}}{{.Subnet}} {{end}}', name], {
      check: false,
    });
    if (rc === 0) {
      if (!out.split(/\s+/).includes(subnet)) {
        warn(
          `network ${name} exists with subnet ${out.trim() || '?'}, not ${subnet}: remove it (its ` +
            'containers first) and apply again, or the firewall rules miss this agent',
        );
      }
      continue;
    }
    const base = subnet.slice(0, subnet.lastIndexOf('.'));
    await plan.do(`create network ${name} (${subnet})`, [
      'docker',
      'network',
      'create',
      '--label',
      `${LABEL}=${cfg.name}`,
      '--subnet',
      subnet,
      '--gateway',
      `${base}.1`,
      '--ip-range',
      `${base}.128/25`,
      '-o',
      `com.docker.network.bridge.name=${bridge}`,
      name,
    ]);
  }
  // each person's channels network: their service, their companions and the hub; no agent, so no fixed subnet
  for (const who of channels.people(cfg)) {
    const name = channels.networkOf(who);
    if (run(['docker', 'network', 'inspect', name], { check: false })[0] === 0) continue;
    await plan.do(`create network ${name}`, ['docker', 'network', 'create', '--label', `${LABEL}=${cfg.name}`, name]);
  }
}

export function project(cfg: Cluster, stack: string): string {
  if (cfg.deploy === 'coolify') return coolify.stackUuid(stackFolder(cfg, stack)) ?? stack;
  return stack;
}

export function containers(cfg: Cluster, stack: string, service?: string, allStates = false): string[] {
  const cmd = ['docker', 'ps', '-q', '--filter', `label=com.docker.compose.project=${project(cfg, stack)}`];
  if (service) cmd.push('--filter', `label=com.docker.compose.service=${service}`);
  if (allStates) cmd.splice(2, 0, '-a');
  const [rc, out] = run(cmd, { check: false });
  return rc === 0 ? out.split(/\s+/).filter(Boolean) : []; // Docker's error (or a missing docker) names no container
}

// A container as one look at the host shows it.
interface Seen {
  id: string;
  project: string;
  running: boolean;
  ref: string; // the image as the container names it
  image: string; // the id of the image it runs
}

// Every container and image tag, looked at once: asking Docker about each stack and each of its containers took about a
// second a stack, and a pass over the stacks asks about every one.
interface Look {
  containers: Seen[];
  tags: Map<string, string>; // tag -> image id
}

function lookAtHost(): Look | null {
  const [prc, ids] = run(['docker', 'ps', '-aq', '--no-trunc'], { check: false });
  if (prc !== 0) return null;
  const all = ids.split(/\s+/).filter(Boolean);
  const format =
    '{{.Id}}\t{{index .Config.Labels "com.docker.compose.project"}}\t{{.State.Running}}\t{{.Config.Image}}\t{{.Image}}';
  const found: Seen[] = [];
  if (all.length) {
    const [irc, out] = run(['docker', 'inspect', '-f', format, ...all], { check: false });
    if (irc !== 0) return null; // one went meanwhile: ask about each as before
    for (const line of out.split('\n').filter(Boolean)) {
      const [id = '', project = '', running = '', ref = '', image = ''] = line.split('\t');
      found.push({ id, project, running: running === 'true', ref, image });
    }
  }
  const [lrc, listing] = run(['docker', 'image', 'ls', '--no-trunc', '--format', '{{.Repository}}:{{.Tag}}\t{{.ID}}'], {
    check: false,
  });
  if (lrc !== 0) return null;
  const tags = new Map<string, string>();
  for (const line of listing.split('\n').filter(Boolean)) {
    const [tag = '', id = ''] = line.split('\t');
    tags.set(tag, id);
  }
  return { containers: found, tags };
}

let looking: { look: Look | null } | null = null;

// Run `fn` with whyDeploy and staleImages reading one look at the host, taken when first asked and again after any
// deploy (which changes what runs).
export async function observing<T>(fn: () => Promise<T>): Promise<T> {
  looking = { look: null };
  try {
    return await fn();
  } finally {
    looking = null;
  }
}

function forgetLook(): void {
  if (looking) looking.look = null;
}

function seen(): Look | null {
  if (!looking) return null;
  looking.look ??= lookAtHost();
  return looking.look;
}

function withTag(ref: string): string | null {
  if (ref.includes('@')) return null;
  return ref.slice(ref.lastIndexOf('/') + 1).includes(':') ? ref : `${ref}:latest`;
}

// The containers of a stack from the look, or null without one.
function stackSeen(cfg: Cluster, stack: string, allStates: boolean): Seen[] | null {
  const look = seen();
  if (!look) return null;
  const name = project(cfg, stack);
  return look.containers.filter((c) => c.project === name && (allStates || c.running));
}

// Image tags that name another image than running containers use; by id, since a cached build keeps its old
// creation time.
export function staleImages(cfg: Cluster, stack: string): string[] {
  const look = seen();
  const lagOf = (c: Seen): string => {
    const id = look?.tags.get(withTag(c.ref) ?? '');
    if (id === undefined) return imageLag(c.id); // gone, or named by its digest: Docker says which
    return id === c.image ? '' : `runs an older ${c.ref}`;
  };
  const lags = stackSeen(cfg, stack, false)?.map(lagOf) ?? containers(cfg, stack).map(imageLag);
  const out = new Set<string>();
  for (const lag of lags) if (lag.startsWith('runs an older ')) out.add(lag.slice('runs an older '.length));
  return [...out].sort();
}

// Why an agent gave no answer about its T3 chats.
export const T3 = {
  STOPPED: 'its container is not running',
  UNREADABLE: 'its Accounts app did not answer',
} as const;
export const ASK_T3_S = 60;

// The agent's own answer about its T3 (contracts' `runtime`, asked of its Accounts app inside its container), or why
// there is none (one of T3, or T3's refusal in its words). The host never opens T3's database itself.
export function askT3<C extends Call>(cfg: Cluster, agent: AgentCfg, spec: C, input: Input<C>): Output<C> | string {
  const first = containers(cfg, `agentlab-agent-${agent.id}`, 'agent')[0];
  if (!first) return T3.STOPPED;
  const key = (readText(`${cfg.data}/${render.ACCOUNTS_KEYS_DIR}/${agent.id}.key`) ?? '').trim();
  const asked = curl(spec, input, `http://127.0.0.1:${render.PORTS.accounts}`, { [KEY_HEADER]: key }, ASK_T3_S);
  let rc: number;
  let out: string;
  try {
    [rc, out] = run(['docker', 'exec', '-i', '-u', 'agent', first, ...asked.argv], {
      check: false,
      timeout: ASK_T3_S + 5,
      input: asked.stdin,
    });
  } catch (error) {
    if (error instanceof TimeoutExpired) return T3.UNREADABLE;
    throw error;
  }
  try {
    return answer(spec, rc, out);
  } catch (error) {
    return error instanceof CallError && error.status === 409 ? error.message : T3.UNREADABLE;
  }
}

// Whether a T3 turn is in progress; a stopped agent is idle, one that can't answer counts as busy.
export function agentBusy(cfg: Cluster, agent: AgentCfg): boolean {
  const got = askT3(cfg, agent, runtime.busy, {});
  if (got === T3.STOPPED) return false;
  return typeof got === 'object' ? got.busy : true;
}

export function agentOf(cfg: Cluster, stack: string): AgentCfg | undefined {
  return cfg.agents.find((a) => stack === `agentlab-agent-${a.id}`);
}

// Whether a stack deploys, and why:
//   asked    forced (--force, or the stack named)      changed  its rendered file differs from the deployed one
//   stopped  it has no containers at all               newer    a newer image than its containers run (detail: tags)
//   current  nothing to do                             busy     a newer image, but its agent is mid-turn (detail: id)
export type DeployKind = 'asked' | 'changed' | 'stopped' | 'newer' | 'current' | 'busy';
const DEPLOYS: ReadonlySet<DeployKind> = new Set(['asked', 'changed', 'stopped', 'newer']);

export class Reason {
  readonly kind: DeployKind;
  readonly detail: string;

  constructor(kind: DeployKind, detail = '') {
    this.kind = kind;
    this.detail = detail;
  }

  deploys(): boolean {
    return DEPLOYS.has(this.kind);
  }

  // What a deploy line adds: only a newer image says why.
  note(): string {
    return this.kind === 'newer' ? ` (newer image: ${this.detail})` : '';
  }

  // Why a stack with a newer image waits, or ''.
  skip(): string {
    if (this.kind !== 'busy') return '';
    return `${this.detail} busy (a T3 turn is running); its new image goes live on the next apply`;
  }
}

// Whether and why the stack deploys; a changed image restarts an agent only while idle, unless forced.
export function whyDeploy(cfg: Cluster, stack: string, text: string, force = false): Reason {
  if (force) return new Reason('asked');
  if (changedSinceDeploy(cfg, stack, text)) return new Reason('changed');
  // Stopped containers count as deployed, so apply never restarts a companion stopped on purpose.
  if (!(stackSeen(cfg, stack, true) ?? containers(cfg, stack, undefined, true)).length) return new Reason('stopped');
  const stale = staleImages(cfg, stack);
  if (!stale.length) return new Reason('current');
  const agent = agentOf(cfg, stack);
  if (agent && agentBusy(cfg, agent)) return new Reason('busy', agent.id);
  return new Reason('newer', stale.join(', '));
}

// Stacks deployed this run: a second Coolify deploy while the first still runs would race it.
export const DEPLOYED = new Set<string>();
export const SETTLE_S = 15 * 60;
export const STUCK_S = 3 * 60; // no container of the new render while an old one still stands: Coolify couldn't replace it
export const PULL_S = 10 * 60;
const LEFTOVER = /^[0-9a-f]{12}_/;
const GONE = 'is no longer on this host'; // how imageLag ends for a container whose image tag was removed

export function deployedThisRun(stack: string): boolean {
  return DEPLOYED.has(stack);
}

// Bring one stack up to its rendered file and current images; true when it was (or would be) deployed.
export async function deploy(
  cfg: Cluster,
  stack: string,
  kind: StackKind,
  key: string | null,
  plan: Plan,
  force = false,
): Promise<boolean> {
  const path = composeFile(cfg, stack);
  const text = readFileSync(path, 'utf8');
  const why = whyDeploy(cfg, stack, text, force);
  if (why.kind === 'busy') say(`  ${why.skip()}`);
  if (!why.deploys()) return false;
  const note = why.note();
  const api = cfg.deploy === 'coolify' ? new coolify.Api(cfg) : null;
  if (!api) {
    await plan.do(`deploy ${stack}${note}`, [
      'docker',
      'compose',
      '-p',
      stack,
      '-f',
      path,
      'up',
      '-d',
      '--remove-orphans',
    ]);
  } else {
    await plan.do(`deploy ${stack} through Coolify${note}`, null, () =>
      coolify.deploy(api, cfg, stack, kind, key, stackFolder(cfg, stack), text),
    );
  }
  if (!plan.dry) {
    DEPLOYED.add(stack);
    forgetLook();
    markDeployed(cfg, stack, text);
    const retry = api
      ? async (stuck: string[]): Promise<void> => {
          for (const name of stuck) forceRemove(name);
          await coolify.deploy(api, cfg, stack, kind, key, stackFolder(cfg, stack), text);
        }
      : undefined;
    await settle(cfg, stack, kind, text, retry ? { onStuck: retry } : {});
    const agent = agentOf(cfg, stack);
    if (agent) await isolate(cfg, plan, [agent]); // the new container waits for this before its first downloads
  }
  return true;
}

export interface SettleOptions {
  timeoutS?: number;
  sleep?: Sleep;
  now?: () => number;
  onStuck?: (names: string[]) => Promise<void>;
}

// Wait until every service runs in a container from this render; fail with their states otherwise. When an old
// container still stands STUCK_S in with no new one made for its service, onStuck(the names) gets one go at it.
export async function settle(
  cfg: Cluster,
  stack: string,
  kind: StackKind,
  text: string,
  opts: SettleOptions = {},
): Promise<void> {
  const timeoutS = opts.timeoutS ?? SETTLE_S;
  const sleep = opts.sleep ?? clock.sleep;
  const now = opts.now ?? clock.now;
  let onStuck = opts.onStuck;
  const want = render.renderedDigest(text);
  const wanted = composeImages(text);
  const services = new Set(wanted.keys());
  const obtained = new Map<string, string>(); // image -> obtainImage's answer, asked once per settle
  const start = now();
  const deadline = start + timeoutS;
  let seen = '';
  let broken: [string, string][] = [];
  let rows: ContainerRow[] = [];
  let lags = new Map<string, string>();
  let pause = 1; // a stack is often up within seconds: look again soon, then every 5 s
  for (;;) {
    rows = stackContainers(cfg, stack);
    lags = new Map(rows.filter((r) => !LEFTOVER.test(r.name)).map((r) => [r.name, imageLag(r.name)]));
    const current = (r: ContainerRow): boolean =>
      !LEFTOVER.test(r.name) && (!want || r.rendered === want) && !lags.get(r.name);
    const ours = rows.filter(current);
    const made = new Set(ours.map((r) => r.service));
    const old = rows.filter((r) => !LEFTOVER.test(r.name) && !current(r) && !made.has(r.service)).map((r) => r.name);
    const states = rows.map((r) => `${r.name} ${r.state}`).join(', ') || 'no containers';
    const progress = `${states}; Coolify: ${(await coolifyState(cfg, stack)) || '-'}`;
    if (progress !== seen) {
      say(`  ${stack} +${Math.round(now() - start)}s: ${progress}`);
      seen = progress;
    }
    // a container on an image no longer on the host waits for the deploy to replace it; only an image the render wants
    // that can't be had leaves nothing to replace it with
    const hopeless = rows
      .filter((r) => lags.get(r.name)?.endsWith(GONE))
      .flatMap((r): [string, string][] => {
        const image = wanted.get(r.service);
        if (!image) return [];
        if (!obtained.has(image)) obtained.set(image, obtainImage(image));
        const why = obtained.get(image);
        return why ? [[r.name, `${lags.get(r.name)}; ${why}`]] : [];
      });
    if (hopeless.length) {
      broken = hopeless;
      break;
    }
    if (onStuck && old.length && now() - start >= STUCK_S) {
      warn(`${stack}: ${old.join(', ')} still stand${old.length === 1 ? 's' : ''} after the deploy; replacing it`);
      const go = onStuck;
      onStuck = undefined;
      await go(old);
      continue;
    }
    const up = new Set(ours.filter((r) => isUp(r, kind)).map((r) => r.service));
    if (services.size && [...services].every((s) => up.has(s))) {
      const leftovers = rows.filter((r) => LEFTOVER.test(r.name)).map((r) => r.name);
      if (leftovers.length) {
        warn(`${stack}: containers left by an earlier, interrupted deploy: ${leftovers.join(', ')} (docker rm them)`);
      }
      return;
    }
    broken = ours
      .filter((r) => !up.has(r.service))
      .map((r): [string, string] => [r.name, dockerError(r.name)])
      .filter(([, err]) => err);
    if (broken.length || now() >= deadline) break;
    await sleep(pause);
    pause = Math.min(pause * 2, 5);
  }
  const errors = new Map(broken);
  const states =
    rows
      .map((r) => {
        const note = errors.get(r.name) || lags.get(r.name);
        return `${r.name} ${r.state}${note ? ` (${note})` : ''}`;
      })
      .join(', ') || 'no containers';
  const why = errors.size ? 'failed to start' : `did not come up within ${Math.floor(timeoutS / 60)} min`;
  throw new Failed(`${stack} ${why}: ${states}${await coolifyStatus(cfg, stack)}`);
}

// docker rm -f; when the runtime never reports the container's exit (a task stuck in the kernel), its shim is killed
// first. The stuck task itself stays until the host reboots.
export function forceRemove(name: string): void {
  const remove = (): [number, string] => {
    try {
      return run(['docker', 'rm', '-f', name], { check: false, timeout: 120 });
    } catch (error) {
      if (error instanceof TimeoutExpired) return [1, 'docker rm timed out'];
      throw error;
    }
  };
  if (remove()[0] === 0) return;
  const cid = run(['docker', 'inspect', '-f', '{{.Id}}', name], { check: false })[1].trim();
  if (!/^[0-9a-f]{64}$/.test(cid)) return;
  const pids = run(['pgrep', '-f', `containerd-shim-runc-v2 .*-id ${cid}`], { check: false })[1].split(/\s+/);
  for (const pid of pids.filter(Boolean)) run(['kill', '-9', pid], { check: false });
  const [rc, out] = remove();
  if (rc)
    throw new Failed(`${name} cannot be removed even with its shim gone (${out.slice(-300)}); the host needs a reboot`);
  warn(
    `${name} would not stop (a process stuck in the kernel), so its shim was killed to remove it; that process ` +
      'stays until the host reboots',
  );
}

// '' when the container is observed running the image its tag names now, else why not: the image is gone, or the tag
// moved on to a rebuild the deploy never applied.
export function imageLag(name: string): string {
  const [rc, out] = run(['docker', 'inspect', '-f', '{{.Config.Image}}\t{{.Image}}', name], { check: false });
  const [ref = '', has = ''] = out.trim().split('\t');
  if (rc !== 0 || !ref || !has) return 'its image cannot be read';
  const [irc, id] = run(['docker', 'image', 'inspect', '-f', '{{.Id}}', ref], { check: false });
  if (irc !== 0) return `its image ${ref} ${GONE}`;
  return id.trim() === has ? '' : `runs an older ${ref}`;
}

export function dockerError(name: string): string {
  const [rc, out] = run(['docker', 'inspect', '-f', '{{.State.Error}}', name], { check: false });
  return rc === 0 ? out.trim() : '';
}

function isUp(row: ContainerRow, kind: StackKind): boolean {
  return row.state === 'running' || (kind === 'companion' && row.status.startsWith('Exited (0)'));
}

// Service names of a rendered compose file (two-space keys under `services:`).
export function composeServices(text: string): Set<string> {
  return new Set(composeImages(text).keys());
}

// Each service of a rendered compose file with the image it runs ('' when it names none).
export function composeImages(text: string): Map<string, string> {
  const at = text.indexOf('\nservices:\n');
  const body = at < 0 ? '' : text.slice(at + '\nservices:\n'.length);
  const found = new Map<string, string>();
  let service = '';
  for (const line of body.split('\n')) {
    if (line && !line.startsWith(' ')) break;
    const name = /^ {2}([\w.-]+):\s*$/.exec(line)?.[1];
    if (name) found.set((service = name), '');
    const image = /^ {4}image:\s*"?([^"\s]+)"?\s*$/.exec(line)?.[1];
    if (image && service) found.set(service, image);
  }
  return found;
}

// '' when `image` is on the host or was just pulled, else why the deploy cannot have it. agentlab's own images are
// built here, never pulled: a registry's image of that name would be someone else's.
export function obtainImage(image: string): string {
  if (images.present(image)) return '';
  if (images.builtHere(image)) return `${image} is not on this host, and only a build makes it (agentctl images build)`;
  say(`  pulling ${image}`);
  let rc: number;
  let out: string;
  try {
    [rc, out] = run(['docker', 'pull', '-q', image], { check: false, timeout: PULL_S });
  } catch (error) {
    if (error instanceof TimeoutExpired) return `${image} is not on this host, and pulling it took over ${PULL_S} s`;
    throw error;
  }
  return rc === 0 ? '' : `${image} is not on this host and cannot be pulled: ${out.trim().slice(-300)}`;
}

export function stackContainers(cfg: Cluster, stack: string): ContainerRow[] {
  const fmt =
    '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Label "com.docker.compose.service"}}\t{{.Label "agentlab.rendered"}}';
  const cmd = [
    'docker',
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${project(cfg, stack)}`,
    '--format',
    fmt,
  ];
  const out: ContainerRow[] = [];
  for (const line of run(cmd, { check: false })[1].split('\n')) {
    const parts = line.split('\t');
    if (parts.length !== 5) continue;
    const [name = '', state = '', status = '', service = '', digestText = ''] = parts;
    out.push({ name, state, status, service, rendered: digestText });
  }
  return out;
}

// The service's status in Coolify (running:healthy, starting:unhealthy, …); '' when Coolify doesn't deploy this stack
// or doesn't answer.
export async function coolifyState(cfg: Cluster, stack: string): Promise<string> {
  const uuid = cfg.deploy === 'coolify' ? coolify.stackUuid(stackFolder(cfg, stack)) : null;
  if (!uuid) return '';
  try {
    const got = await new coolify.Api(cfg).call('GET', `/services/${uuid}`);
    return isObject(got) ? str(got['status']) : '';
  } catch {
    return '';
  }
}

// '; Coolify reports …' for a failure message, when Coolify deploys this stack and answers.
export async function coolifyStatus(cfg: Cluster, stack: string): Promise<string> {
  const status = await coolifyState(cfg, stack);
  return status ? `; Coolify reports the service as ${status}` : '';
}

const SETTLE_TRIES = 10;
const SETTLE_WAIT_S = 3; // a stack Coolify is still recreating: its old containers go as they're listed

// [container, its networks] of a stack's service. A container that goes between the listing and the look (a recreate
// still under way) means the list is stale, so it's read again: its replacement is the one to set up.
export async function serviceNetworks(
  cfg: Cluster,
  stack: string,
  service: string,
  sleep: Sleep = clock.sleep,
): Promise<[string, Record<string, unknown>][]> {
  for (let i = 0; i < SETTLE_TRIES; i++) {
    const out: [string, Record<string, unknown>][] = [];
    let stale = false;
    for (const cid of containers(cfg, stack, service)) {
      const [rc, text] = run(['docker', 'inspect', '-f', '{{.State.Status}} {{json .NetworkSettings.Networks}}', cid], {
        check: false,
      });
      const [status = '', networks = ''] = text.trim().split(/ (.*)/s);
      // one being removed (Coolify replacing it) can't join a network; wait for its successor
      if (rc || status === 'removing' || status === 'dead') {
        stale = true;
        break;
      }
      const parsed: unknown = JSON.parse(networks || '{}');
      out.push([cid, isObject(parsed) ? parsed : {}]);
    }
    if (!stale) return out;
    await sleep(SETTLE_WAIT_S);
  }
  throw new Failed(
    `${stack} ${service} kept changing under agentctl for ${SETTLE_TRIES * SETTLE_WAIT_S} s; run apply again`,
  );
}

// Connect the edge, gate, hub and Docket to every agent network; recreates drop this, so it reruns every apply.
export async function connect(cfg: Cluster, plan: Plan): Promise<void> {
  const joiners: [string, string, string | null][] = [
    ['agentlab-core', 'edge', null],
    ['agentlab-core', 'gate', 'gate'],
    ['agentlab-core', 'hub', 'hub'],
    [render.DOCKET_STACK, 'docket', 'docket'],
  ];
  for (const [stack, service, alias] of joiners) {
    for (const [cid, joined] of await serviceNetworks(cfg, stack, service)) {
      for (const a of cfg.agents) {
        const net = render.network(a.id);
        if (net in joined) continue;
        const cmd = ['docker', 'network', 'connect', ...(alias ? ['--alias', alias] : []), net, cid];
        await plan.do(`connect ${service} to ${net}`, cmd);
      }
    }
  }
  // the hub manages each person's channels on their channels network
  for (const [cid, joined] of await serviceNetworks(cfg, 'agentlab-core', 'hub')) {
    for (const who of channels.people(cfg)) {
      const net = channels.networkOf(who);
      if (net in joined) continue;
      await plan.do(`connect hub to ${net}`, ['docker', 'network', 'connect', '--alias', 'hub', net, cid]);
    }
  }
}

// Keep each agent container on its own network only (Coolify adds one; the firewall knows only agentlab-<id>).
export async function isolate(cfg: Cluster, plan: Plan, agents?: AgentCfg[]): Promise<void> {
  for (const a of agents ?? cfg.agents) {
    for (const [cid, joined] of await serviceNetworks(cfg, `agentlab-agent-${a.id}`, 'agent')) {
      for (const net of Object.keys(joined)
        .filter((n) => n !== render.network(a.id))
        .sort()) {
        await plan.do(`take agent ${a.id} off ${net}`, ['docker', 'network', 'disconnect', net, cid]);
      }
    }
  }
}

export async function stop(cfg: Cluster, stack: string, plan: Plan): Promise<void> {
  const uuid = cfg.deploy === 'coolify' ? coolify.stackUuid(stackFolder(cfg, stack)) : null;
  if (uuid) await plan.do(`stop ${stack}`, null, () => new coolify.Api(cfg).call('POST', `/services/${uuid}/stop`));
  else await plan.do(`stop ${stack}`, ['docker', 'compose', '-p', stack, '-f', composeFile(cfg, stack), 'stop']);
}

// Start agentlab's long-running containers that are stopped (a deploy only follows compose changes, so a container
// stopped by hand or by a disk shrink that couldn't restart it stayed down through every apply).
export async function revive(cfg: Cluster, plan: Plan, only?: ReadonlySet<string>): Promise<void> {
  for (const stack of render.stacks(cfg).keys()) {
    if ((only && !only.has(stack)) || deployedThisRun(stack)) continue; // Coolify is starting those itself
    const up = new Set(containers(cfg, stack));
    for (const cid of containers(cfg, stack, undefined, true)) {
      if (up.has(cid)) continue;
      const [rc, info] = run(['docker', 'inspect', '-f', '{{.Name}} {{.HostConfig.RestartPolicy.Name}}', cid], {
        check: false,
      });
      const text = info.trim().replace(/^\/+/, '');
      const at = text.indexOf(' ');
      const [name, policy] = at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
      if (rc === 0 && (policy === 'always' || policy === 'unless-stopped')) {
        await plan.do(`start ${name} (it was stopped)`, ['docker', 'start', cid]);
      }
    }
  }
}

export async function start(cfg: Cluster, stack: string, plan: Plan): Promise<void> {
  const uuid = cfg.deploy === 'coolify' ? coolify.stackUuid(stackFolder(cfg, stack)) : null;
  if (uuid) await plan.do(`start ${stack}`, null, () => new coolify.Api(cfg).call('POST', `/services/${uuid}/start`));
  else await plan.do(`start ${stack}`, ['docker', 'compose', '-p', stack, '-f', composeFile(cfg, stack), 'up', '-d']);
}

// Stop and delete a stack's containers (never its data).
export async function remove(cfg: Cluster, stack: string, plan: Plan): Promise<void> {
  const folder = stackFolder(cfg, stack);
  const uuid = cfg.deploy === 'coolify' ? coolify.stackUuid(folder) : null;
  if (uuid) {
    const api = new coolify.Api(cfg);
    await plan.do(`delete Coolify service ${stack}`, null, () =>
      api.call('DELETE', `/services/${uuid}?delete_volumes=false`),
    );
  } else if (isFile(composeFile(cfg, stack))) {
    await plan.do(`remove ${stack}`, ['docker', 'compose', '-p', stack, '-f', composeFile(cfg, stack), 'down']);
  } else if (containers(cfg, stack, undefined, true).length) {
    warn(`${stack} has containers but no compose file; remove them with docker rm`);
  }
  if (isDir(folder))
    await plan.do(`remove ${folder}`, null, () => {
      removeFolder(folder);
    });
}

function removeFolder(folder: string): void {
  for (const name of readdirSync(folder)) rmSync(join(folder, name));
  rmdirSync(folder);
}

export async function removeNetwork(name: string, plan: Plan): Promise<void> {
  if (run(['docker', 'network', 'inspect', name], { check: false })[0] === 0) {
    await plan.do(`remove network ${name}`, null, () => disconnectAndRemove(name));
  }
}

// Retried: Coolify deletes a stack in the background, so its containers can still be leaving.
export async function disconnectAndRemove(name: string, tries = 20, sleep: Sleep = clock.sleep): Promise<void> {
  let out = '';
  for (let i = 0; i < tries; i++) {
    const parsed: unknown = JSON.parse(run(['docker', 'network', 'inspect', name])[1]);
    const info = Array.isArray(parsed) && isObject(parsed[0]) ? parsed[0] : {};
    const attached = isObject(info['Containers']) ? Object.keys(info['Containers']) : [];
    for (const cid of attached) run(['docker', 'network', 'disconnect', '-f', name, cid], { check: false });
    let rc: number;
    [rc, out] = run(['docker', 'network', 'rm', name], { check: false });
    if (!rc) return;
    await sleep(3);
  }
  throw new Failed(`could not remove network ${name}: ${out}`);
}

// Rendered stacks no longer in the config (an agent or companion removed by hand from cluster.toml).
export function orphans(cfg: Cluster): string[] {
  const folder = rendered(cfg, 'compose');
  const known = new Set(render.stacks(cfg).keys());
  const found = isDir(folder) ? readdirSync(folder).sort() : [];
  const out = found.filter((s) => !known.has(s));
  for (const s of out)
    say(`  ${s} is no longer in cluster.toml: \`agentctl agent remove\` cleans it up, or remove it by hand`);
  return out;
}
