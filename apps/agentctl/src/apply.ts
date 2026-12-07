// `agentctl apply`: idempotent; every step reads current state and changes only what differs.
import { companionThreads } from '@agentlab/companion-store';
import { HUB_KEY_FILE } from '@agentlab/contracts/hub-companion';
import { AGENT_HOME, PUBLIC_READY, readPublicReady, within, type PublicReady } from '@agentlab/cluster';
import { SafeFolder } from '@agentlab/files/safe';
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { agentDir, NotAFolder, refused, withAgentFolder } from './agentfolder.ts';
import * as channels from './channels.ts';
import * as cloudflare from './cloudflare.ts';
import {
  HOST_AGENT_ID,
  person,
  persistSeeds,
  privateHttps,
  privateNetwork,
  type AgentCfg,
  type Cluster,
  type CompanionCfg,
} from './config.ts';
import * as convert from './convert.ts';
import * as deploy from './deploy.ts';
import * as disks from './disks.ts';
import * as earlyoom from './earlyoom.ts';
import * as health from './health.ts';
import * as hostagent from './hostagent.ts';
import * as hostsfile from './hostsfile.ts';
import * as images from './images.ts';
import * as install from './install.ts';
import { queueFolders } from './queuefolders.ts';
import * as render from './render.ts';
import * as rollout from './rollout.ts';
import * as safeguards from './safeguards.ts';
import { progress } from './steps.ts';
import * as template from './template.ts';
import {
  AGENT_UID,
  chown,
  Failed,
  exists,
  isDir,
  isObject,
  needRoot,
  Plan,
  readText,
  REPO,
  run,
  say,
  stamp,
  warn,
  writeAtomic,
  writeIfChanged,
  writeJson,
} from './util.ts';
import * as wslhost from './wslhost.ts';

export const FIREWALL_UNIT = 'agentlab-firewall.service';

// What `agentctl apply` reports.
export interface Applied {
  changed_files: string[];
  companion_templates: Record<string, template.Result>;
  conversions: convert.Launch[]; // the btrfs conversions launched, each with whether it came up
}

// One line of an agent's ~/.agentlab/companions.json.
export interface CompanionEntry {
  name: string;
  display_name: string;
}

export async function folders(cfg: Cluster, plan: Plan): Promise<void> {
  const data = cfg.data;
  // hub/data holds phone-push keys: root only.
  const priv = [
    `${data}/secrets`,
    `${data}/secrets/agents`,
    `${data}/secrets/companions`,
    `${data}/backups`,
    `${data}/hub/data`,
  ];
  const shared = [
    `${data}/disks`,
    `${data}/shared`,
    `${data}/rendered`,
    `${data}/hub`,
    `${data}/hub/watch`,
    `${data}/hub/watch/requests`,
    `${data}/companions`,
    `${data}/queues`,
    `${data}/files`,
  ];
  if (cfg.storage.mode === 'per-person') shared.push(`${data}/people`);
  else if (!cfg.storage.pool_size) shared.push(`${data}/agents`);
  if (cfg.auth.ingress === 'public' || privateHttps(cfg)) priv.push(`${data}/edge-acme`);
  for (const path of [...priv, ...shared]) {
    if (isDir(path)) continue;
    const mode = priv.includes(path) ? 0o700 : 0o755;
    await plan.do(`create ${path}`, null, () => mkdirSync(path, { recursive: true, mode }));
  }
  // earlier applies made it the agent user's; it holds every agent's File Browser folder, so it is root's
  const files = lstatSync(`${data}/files`, { throwIfNoEntry: false });
  if (files?.isDirectory() && files.uid !== 0)
    await plan.do(`give ${data}/files back to root`, null, () => {
      chownSync(`${data}/files`, 0, 0);
    });
}

// Create path and missing parents owned by the agent user (else Docker creates them as root). Only below folders
// root alone writes: it follows links; in an agent's files, agentDir.
export function owned(path: string, mode = 0o755, uid = AGENT_UID): void {
  const missing: string[] = [];
  let p = path;
  while (!exists(p)) {
    missing.push(p);
    p = dirname(p);
  }
  for (const m of missing.toReversed()) {
    mkdirSync(m, mode);
    chown(m, uid);
  }
}

function secretFile(path: string, text: string, owner?: number): void {
  writeAtomic(path, text, 0o600, owner === undefined ? undefined : { uid: owner, gid: owner });
}

function read(path: string): string {
  return (readText(path) ?? '').trim();
}

function token(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

export async function agentFiles(cfg: Cluster, a: AgentCfg, plan: Plan): Promise<void> {
  const env = `${cfg.data}/secrets/agents/${a.id}.env`;
  if (!exists(env))
    await plan.do(`create ${env} (the agent's extra environment, empty)`, null, () => {
      secretFile(env, '');
    });
  // the agent's home is the agent's to change: nothing below is made or changed through a link it put there
  const userdata = 'home/.t3/userdata'; // must exist before deploy, or Docker creates it as root
  if (!isDir(`${a.path}/${userdata}`))
    await plan.do(`create ${a.path}/${userdata}`, null, () => {
      refused(() => {
        agentDir(a.path, userdata).close();
      });
    });
  for (const sub of disks.NOCOW) {
    if (refused(() => disks.wantsNocow(a.path, sub)))
      await plan.do(`turn off copy-on-write for ${a.path}/${sub} (busy databases)`, null, () => {
        refused(() => {
          disks.nocow(a.path, sub);
        });
      });
  }
  await volumeFolders(cfg, a, plan);
  // File Browser's folder, which its container (the agent's uid) writes; <data>/files itself is root's
  const folder = render.filesData(cfg, a);
  const text = render.filesConfig();
  if (filesConfig(folder) !== text) {
    await plan.do(`write the file manager config for ${a.id}`, null, () => {
      refused(() => {
        using f = agentDir(dirname(folder), basename(folder));
        f.write('config.yaml', text, { mode: 0o600 });
      });
    });
  }
}

function filesConfig(folder: string): string | undefined {
  try {
    using f = new SafeFolder(dirname(folder), basename(folder));
    return f.read('config.yaml');
  } catch {
    return undefined;
  }
}

// An agent's [volumes]: agentlab's own sources (<data>/volumes/<name>) and the mount points in its home, made before
// deploy and owned by the agent user, or Docker creates them as root. A source the admin named is theirs: never
// created here (an empty folder would hide a disk that isn't mounted yet), only reported.
export async function volumeFolders(cfg: Cluster, a: AgentCfg, plan: Plan): Promise<void> {
  for (const v of render.volumesOf(cfg, a)) {
    if (!isDir(v.source)) {
      if (!v.default_source) warn(`[volumes.${v.name}] source ${v.source} is missing: mount or create it`);
      else
        await plan.do(`create ${v.source} (volume ${v.name})`, null, () => {
          mkdirSync(dirname(v.source), { recursive: true, mode: 0o755 });
          owned(v.source);
        });
    }
    if (!within(v.target, AGENT_HOME)) continue;
    // The home is the agent's to write: every part is opened without following links, so root never creates or
    // chowns a folder through a link the agent planted.
    const home = `${a.path}/home`;
    const rel = v.target.slice(AGENT_HOME.length + 1);
    const state = mountPoint(home, rel);
    if (state === 'ok') continue;
    if (state !== 'missing') {
      warn(`volume ${v.name}: ~/${rel} in ${a.id}'s home is not a plain folder (${state}); left as it is`);
      continue;
    }
    await plan.do(`create ${home}/${rel} (where ${a.id} mounts volume ${v.name})`, null, () => {
      new SafeFolder(home, rel, { create: true }).close();
    });
  }
}

// 'ok' when ~/rel is a real folder all the way down, 'missing' when a part is absent, else why it was refused.
export function mountPoint(home: string, rel: string): string {
  try {
    new SafeFolder(home, rel).close();
    return 'ok';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    return code === 'ELOOP' || code === 'ENOTDIR' ? 'a link or a file is in its path' : String(error);
  }
}

// Docket's own folders (its database, its secrets: 0700, its uid) and each agent's link key, the same random key in
// <data>/secrets/docket/links/<id>.key (the service's) and the agent's ~/.config/agent/docket-link-key (0600 both).
export async function docketFiles(cfg: Cluster, plan: Plan): Promise<void> {
  const data = `${cfg.data}/docket`;
  const secrets = `${cfg.data}/${render.DOCKET_SECRETS_DIR}`;
  for (const path of [data, secrets, `${secrets}/links`, `${secrets}/linear`]) {
    if (isDir(path)) continue;
    await plan.do(`create ${path}`, null, () => {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      chown(path, render.DOCKET_UID);
      chmodSync(path, 0o700);
    });
  }
  for (const a of cfg.agents) {
    const mine = `${secrets}/links/${a.id}.key`;
    const home = `${a.path}/home`;
    const theirs = agentKeyOf(home, render.DOCKET_LINK_KEY);
    if (read(mine) && read(mine) === theirs) continue;
    await plan.do(`create the Docket link key of agent ${a.id}`, null, () => {
      const key = read(mine) || theirs || token(32);
      secretFile(mine, `${key}\n`, render.DOCKET_UID);
      writeAgentKey(home, render.DOCKET_LINK_KEY, key);
    });
  }
  const links = `${secrets}/links`;
  const ids = new Set(cfg.agents.map((a) => a.id));
  for (const name of isDir(links) ? readdirSync(links) : []) {
    // a removed agent's key: the service may never dial it again
    if (name.endsWith('.key') && !ids.has(name.slice(0, -4)))
      await plan.do(`remove the Docket link key of ${name.slice(0, -4)}`, null, () => {
        unlinkSync(join(links, name));
      });
  }
  // the service checks the gate's proofs itself: a copy of the session key it can read (the gate's is its uid's only)
  const gateKey = cloudflare.gateSecret(cfg, 'key');
  const copy = `${secrets}/${render.DOCKET_GATE_KEY}`;
  if (gateKey && read(copy) !== gateKey)
    await plan.do("copy the gate's session key for Docket", null, () => {
      secretFile(copy, gateKey, render.DOCKET_UID);
    });
}

// Whether `path` is root's and the gate's group's, with `mode`: what lets the gate read the Accounts keys.
export function gateReadable(path: string, mode: number): boolean {
  const st = statSync(path, { throwIfNoEntry: false });
  return st?.uid === 0 && st.gid === render.GATE_UID && (st.mode & 0o777) === mode;
}

// Each agent's Accounts key, which only the hub (root) and the gate (its group) have besides the agent:
// <data>/secrets/accounts/<id>.key and the agent's ~/.config/agent/accounts-key (0600), the host agent's too.
export async function accountsKeys(cfg: Cluster, plan: Plan): Promise<void> {
  const dir = `${cfg.data}/${render.ACCOUNTS_KEYS_DIR}`;
  if (!gateReadable(dir, 0o750))
    await plan.do(`let the gate's group read ${dir}`, null, () => {
      mkdirSync(dir, { recursive: true, mode: 0o750 });
      chownSync(dir, 0, render.GATE_UID);
      chmodSync(dir, 0o750);
    });
  const homes: [string, string][] = cfg.agents.map((a) => [a.id, `${a.path}/home`]);
  if (cfg.host_agent.enabled) homes.push([HOST_AGENT_ID, cfg.host_agent.home]);
  for (const [id, home] of homes) {
    const mine = `${dir}/${id}.key`;
    const host = id === HOST_AGENT_ID;
    const theirs = host ? read(`${home}/${render.ACCOUNTS_KEY}`) : agentKeyOf(home, render.ACCOUNTS_KEY);
    if (read(mine) && read(mine) === theirs) {
      if (!gateReadable(mine, 0o640))
        await plan.do(`let the gate's group read the Accounts key of agent ${id}`, null, () => {
          chownSync(mine, 0, render.GATE_UID);
          chmodSync(mine, 0o640);
        });
      continue;
    }
    await plan.do(`create the Accounts key of agent ${id}`, null, () => {
      const key = read(mine) || theirs || token(32);
      writeAtomic(mine, `${key}\n`, 0o640, { uid: 0, gid: render.GATE_UID });
      if (host) {
        mkdirSync(dirname(`${home}/${render.ACCOUNTS_KEY}`), { recursive: true, mode: 0o700 });
        secretFile(`${home}/${render.ACCOUNTS_KEY}`, `${key}\n`);
      } else writeAgentKey(home, render.ACCOUNTS_KEY, key);
    });
  }
  const ids = new Set(homes.map(([id]) => id));
  for (const name of isDir(dir) ? readdirSync(dir) : []) {
    // a removed agent's key: nobody calls it with that any more
    if (name.endsWith('.key') && !ids.has(name.slice(0, -4)))
      await plan.do(`remove the Accounts key of ${name.slice(0, -4)}`, null, () => {
        unlinkSync(join(dir, name));
      });
  }
}

// A private Ed25519 key (PKCS#8 PEM) made at `path`, readable by its owner alone.
function signingKey(path: string, owner: { uid: number; gid: number }): void {
  const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  writeAtomic(path, pem, 0o600, owner);
}

// The public key (SPKI PEM) of the private key at `path`, '' while there is none.
function publicOf(path: string): string {
  const pem = read(path);
  return pem ? createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString() : '';
}

// The keys of the owner's approvals (render.HUB_APPROVAL_KEY): the hub's private key in its secrets, each person's
// channels service's in its keys, and each agent's approvers folder with only the public keys (hub.pub, chat.pub when
// its owner has a channels service), mounted read-only, so nothing in the agent can sign one.
export async function approvalKeys(cfg: Cluster, plan: Plan): Promise<void> {
  const hubKey = `${cfg.data}/${render.HUB_APPROVAL_KEY}`;
  if (!read(hubKey))
    await plan.do("create the hub's approval key", null, () => {
      signingKey(hubKey, { uid: 0, gid: 0 });
    });
  const people = new Set(channels.people(cfg));
  for (const who of people) {
    const key = channels.approvalKey(cfg, who);
    if (!read(key))
      await plan.do(`create ${who}'s channels approval key`, null, () => {
        signingKey(key, { uid: channels.CHANNELS_UID, gid: channels.CHANNELS_UID });
      });
  }
  const root = `${cfg.data}/${render.APPROVERS_DIR}`;
  // each agent, and the host agent (its owner the first admin), which reads its folder in place
  const approvers = cfg.agents.map((a) => ({ id: a.id, owner: a.owner }));
  if (cfg.host_agent.enabled) approvers.push({ id: HOST_AGENT_ID, owner: cfg.auth.admins[0] ?? '' });
  for (const a of approvers) {
    const who = person(a.owner);
    const want: Record<string, string> = {
      'hub.pub': publicOf(hubKey),
      'chat.pub': people.has(who) ? publicOf(channels.approvalKey(cfg, who)) : '',
    };
    const dir = `${root}/${a.id}`;
    for (const [name, text] of Object.entries(want)) {
      if (read(`${dir}/${name}`) === text.trim()) continue;
      await plan.do(`${text ? 'write' : 'remove'} ${name} for agent ${a.id}'s approvals`, null, () => {
        if (text) writeAtomic(`${dir}/${name}`, text, 0o644, { uid: 0, gid: 0 });
        else unlinkSync(`${dir}/${name}`);
      });
    }
  }
  // an agent that is gone keeps no keys that would still check approvals
  const kept = new Set(approvers.map((a) => a.id));
  for (const id of (isDir(root) ? readdirSync(root) : []).filter((n) => !kept.has(n)))
    await plan.do(`remove the approvals of agent ${id}, which is gone`, null, () => {
      rmSync(`${root}/${id}`, { recursive: true, force: true });
    });
}

function bridgeKey(cfg: Cluster, comp: CompanionCfg): string {
  return read(`${cfg.data}/secrets/companions/${comp.name}/agent-key.txt`);
}

// Removes the bridge keys of companions no longer on the agent: they never call it again.
export async function staleBridgeKeys(cfg: Cluster, plan: Plan): Promise<void> {
  for (const a of cfg.agents) {
    const home = `${a.path}/home`;
    const names = new Set(cfg.companions.filter((c) => render.agentOf(cfg, c).id === a.id).map((c) => `${c.name}.key`));
    let stale: string[] = [];
    try {
      stale = withAgentFolder(home, render.BRIDGE_KEYS, false, (f) => f.names('.key')).filter((n) => !names.has(n));
    } catch {
      continue; // none yet
    }
    for (const name of stale)
      await plan.do(`remove the bridge key of ${name.slice(0, -4)} from agent ${a.id}`, null, () => {
        withAgentFolder(home, render.BRIDGE_KEYS, false, (f) => {
          f.remove(name);
        });
      });
  }
}

export const BRIDGED_SEED = 'bridged-threads.json'; // in the agent's ~/.agentlab
const ACCOUNTS_STATE = '.local/state/agent/accounts';

// Once per agent: its Accounts app is handed the chats each of its companions started through the bridge before it
// kept them, from the companion's own companion.db, so they stay the companion's. Its Accounts app reads the list on
// start, records that it did (.migrations.json) and removes it; from then on this does nothing.
export async function bridgedSeeds(cfg: Cluster, plan: Plan): Promise<void> {
  for (const a of cfg.agents) {
    const home = `${a.path}/home`;
    if (!isDir(home) || accountsStepDone(home, 'bridged-threads')) continue;
    const seed: Record<string, string[]> = {};
    for (const c of cfg.companions.filter((c) => render.agentOf(cfg, c).id === a.id)) {
      const threads = companionThreads(`${cfg.data}/companions/${c.name}/companion.db`);
      if (threads.length) seed[c.name] = threads;
    }
    const count = Object.values(seed).flat().length;
    if (!count) continue;
    const text = `${JSON.stringify(seed)}\n`;
    try {
      if (withAgentFolder(home, '.agentlab', false, (f) => f.read(BRIDGED_SEED, 16 * 2 ** 20)) === text) continue;
    } catch {
      // no folder yet: written below
    }
    await plan.do(`hand agent ${a.id} the ${count} chats its companions started`, null, () => {
      withAgentFolder(home, '.agentlab', true, (f) => {
        f.write(BRIDGED_SEED, text);
      });
    });
  }
}

// Whether the agent's Accounts app recorded one-time step `step` in its .migrations.json.
function accountsStepDone(home: string, step: string): boolean {
  try {
    const did = withAgentFolder(home, ACCOUNTS_STATE, false, (f) => f.readJson('.migrations.json'));
    return isObject(did) && typeof did[step] === 'string';
  } catch {
    return false; // its Accounts app never started
  }
}

// A key file in the agent's home (`rel`), read without following the agent's links; '' when there is none.
function agentKeyOf(home: string, rel: string): string {
  if (!isDir(home)) return '';
  try {
    return withAgentFolder(home, dirname(rel), false, (f) => (f.read(basename(rel)) ?? '').trim());
  } catch {
    return '';
  }
}

function writeAgentKey(home: string, rel: string, key: string): void {
  if (!isDir(home)) agentDir(dirname(home), basename(home)).close();
  withAgentFolder(home, dirname(rel), true, (f) => {
    f.write(basename(rel), `${key}\n`, AGENT_UID, 0o600);
  });
}

export async function coreFiles(cfg: Cluster, plan: Plan): Promise<void> {
  if (cfg.auth.mode === 'tinyauth') {
    const path = `${cfg.data}/secrets/tinyauth-secret.txt`;
    if (!exists(path))
      await plan.do('create the tinyauth session secret', null, () => {
        secretFile(path, token(16));
      });
  }
  if (privateNetwork(cfg)) await tunnelTokenCopy(cfg, plan);
  if (cfg.auth.mode !== 'none' && !cloudflare.gateSecret(cfg, 'key')) {
    // before the core deploys: without it the hub lets nobody in; rotating it signs everyone out
    await plan.do("create the gate's session key", null, () => cloudflare.saveGateSecret(cfg, 'key', token(32)));
  }
}

// Copy of the root-only tunnel token readable by cloudflared's uid.
export async function tunnelTokenCopy(
  cfg: Cluster,
  plan: Plan,
  from = 'secrets/cloudflare-tunnel.token',
  dir = render.TUNNEL_TOKEN_DIR,
): Promise<void> {
  const src = `${cfg.data}/${from}`;
  const folder = `${cfg.data}/${dir}`;
  const dst = `${folder}/token`;
  const tokenText = readText(src);
  if (tokenText === undefined) return;
  const value = tokenText.trim();
  try {
    if (readText(dst) === value && statSync(dst).uid === render.CLOUDFLARED_UID) return;
  } catch {
    // not there yet
  }
  const which = dir === render.TUNNEL_TOKEN_DIR ? 'the tunnel container' : (dir.split('/').at(-1) ?? dir);
  await plan.do(`give ${which} its copy of the tunnel token`, null, () => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeIfChanged(dst, value, 0o400);
    for (const [path, mode] of [
      [dst, 0o400],
      [folder, 0o500],
    ] as const) {
      chown(path, render.CLOUDFLARED_UID);
      chmodSync(path, mode);
    }
  });
}

// [public]: its tunnel, ingress and DNS (once; a Cloudflare refusal or a network error is a warning, never a stopped
// apply), then the token copy cloudflared-public reads. Before the core deploys, so the container starts with its
// token. The ready marker says whether it all worked (the host tells agents "not live yet: <why>" otherwise).
export async function publicTunnel(cfg: Cluster, plan: Plan): Promise<void> {
  if (!cfg.public.enabled) return publicOff(cfg, plan);
  let outcome: cloudflare.PublicOutcome;
  try {
    outcome = await cloudflare.syncPublic(cfg, plan);
    if (outcome.ok) await tunnelTokenCopy(cfg, plan, cloudflare.PUBLIC_TOKEN, render.PUBLIC_TOKEN_DIR);
  } catch (error) {
    if (!(error instanceof Failed)) {
      await writeReady(cfg, plan, { ok: false, why: `agentctl apply stopped: ${String(error)}` });
      throw error;
    }
    const retry =
      error instanceof cloudflare.NetworkError || (error instanceof cloudflare.ApiError && error.status >= 500);
    warn(
      `public URLs not set up: ${error.message}${retry ? ' (Cloudflare was unreachable or failing: the next apply tries again)' : ''}`,
    );
    outcome = { ok: false, why: error.message };
  }
  await writeReady(cfg, plan, outcome);
}

const readyPath = (cfg: Cluster): string => join(cfg.data, 'state', PUBLIC_READY);

// The marker `agentctl apply` leaves under <data>/state; rewritten only when its answer changes (not `at`).
async function writeReady(cfg: Cluster, plan: Plan, outcome: cloudflare.PublicOutcome): Promise<void> {
  const now = readPublicReady(join(cfg.data, 'state'));
  if (now && now.ok === outcome.ok && now.why === outcome.why && now.hostname === cfg.public.hostname) return;
  const ready: PublicReady = { ...outcome, at: Date.now(), hostname: cfg.public.hostname };
  await plan.do(outcome.ok ? 'mark public URLs live' : `mark public URLs not live (${outcome.why})`, null, () => {
    mkdirSync(join(cfg.data, 'state'), { recursive: true });
    writeJson(readyPath(cfg), ready, 2);
  });
}

// [public] off (or removed): its wildcard DNS and tunnel in Cloudflare go (only what agentlab made), then the token
// files and the ready marker. Nothing is asked of Cloudflare unless apply left traces of it here, so a cluster that
// never used [public] makes no call; when Cloudflare can't be reached the traces stay, and the next apply retries.
export async function publicOff(cfg: Cluster, plan: Plan): Promise<void> {
  const token = join(cfg.data, cloudflare.PUBLIC_TOKEN);
  const copy = join(cfg.data, render.PUBLIC_TOKEN_DIR);
  const traces = [token, copy, readyPath(cfg)].filter((p) => exists(p));
  if (!traces.length) return;
  try {
    if (!(await cloudflare.dropPublic(cfg, plan))) return;
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    warn(`public tunnel not removed (the next apply tries again): ${error.message}`);
    return;
  }
  for (const path of traces) {
    await plan.do(`remove ${path}`, null, () => {
      if (path === copy) chmodSync(copy, 0o700); // its folder is read-only (0500)
      rmSync(path, { recursive: true, force: true });
    });
  }
}

export function upstreamRef(): string {
  const [rc, out] = run(['git', '-C', REPO, 'remote', 'get-url', 'origin'], { check: false });
  return rc === 0 && out.trim() ? out.trim() : REPO;
}

// Seed the agent's companion checkout from the template once; later template changes arrive via template.ts.
// It is made root's and filled through the open folder, so no link the agent puts in its way or in it is followed; the
// agent's once whole (chown -R follows no links).
export function seedCompanion(cfg: Cluster, comp: CompanionCfg): void {
  const agent = render.agentOf(cfg, comp).path;
  const rel = relative(agent, render.companionCheckout(cfg, comp));
  using dir = agentDir(agent, rel, true, 0);
  if (statSync(dir.proc).uid !== 0)
    throw new NotAFolder(`${agent}/${rel} appeared while agentctl seeded it; remove it, then run agentctl apply again`);
  const dst = dir.proc;
  template.writeTemplate(`${dst}/.`); // cpSync takes the fd link itself for a file
  const git = ['git', '-C', dst, '-c', 'user.name=agentlab', '-c', 'user.email=agentlab@localhost'];
  for (const cmd of [
    ['init', '-q', '-b', 'main'],
    ['add', '-A'],
    ['commit', '-q', '-m', `from agentlab ${template.version()}`],
    ['branch', 'template'],
    ['remote', 'add', 'upstream', upstreamRef()],
  ]) {
    run([...git, ...cmd]);
  }
  run(['chown', '-R', `${AGENT_UID}:${AGENT_UID}`, '.'], { cwd: dst });
}

export async function companionFiles(cfg: Cluster, comp: CompanionCfg, plan: Plan): Promise<void> {
  const { data } = cfg;
  const { name } = comp;
  const a = render.agentOf(cfg, comp);
  const home = a.path;
  for (const path of [`${data}/companions/${name}`, `${data}/secrets/companions/${name}`]) {
    if (!isDir(path))
      await plan.do(`create ${path}`, null, () => {
        owned(path, path.includes('/secrets/') ? 0o700 : 0o755);
      });
  }
  // in the agent's files: never made through a link the agent put there
  for (const rel of ['home/.t3/userdata', 'workspace/.companion', 'home/.config/agent', 'workspace/companions']) {
    if (!isDir(`${home}/${rel}`))
      await plan.do(`create ${home}/${rel}`, null, () => {
        refused(() => {
          agentDir(home, rel).close();
        });
      });
  }
  const checkout = render.companionCheckout(cfg, comp);
  if (!exists(checkout)) {
    await plan.do(`seed ${checkout} from the companion template (once; the agent owns it after)`, null, () => {
      refused(() => {
        seedCompanion(cfg, comp);
      });
    });
  }
  // its own bridge key, which tells the agent which companion calls; one an earlier companion has too (they once
  // shared one) is made new
  const mine = `${data}/secrets/companions/${name}/agent-key.txt`;
  const kept = read(mine);
  const earlier = cfg.companions.slice(0, cfg.companions.indexOf(comp));
  const shared = earlier.some((c) => render.agentOf(cfg, c).id === a.id && bridgeKey(cfg, c) === kept);
  const rel = `${render.BRIDGE_KEYS}/${name}.key`;
  if (!kept || shared || agentKeyOf(`${home}/home`, rel) !== kept) {
    await plan.do(`give ${name} its own bridge key into agent ${a.id}`, null, () => {
      const key = kept && !shared ? kept : token(32);
      secretFile(mine, key, AGENT_UID);
      writeAgentKey(`${home}/home`, rel, key);
    });
  }
  const hubKey = `${data}/secrets/companions/${name}/${HUB_KEY_FILE}`;
  if (!exists(hubKey)) {
    await plan.do(`create the key the hub calls ${name}'s API with`, null, () => {
      secretFile(hubKey, token(32), AGENT_UID);
    });
  }
}

export function companionList(cfg: Cluster, a: AgentCfg): CompanionEntry[] {
  return cfg.companions.filter((c) => c.agent === a.id).map((c) => ({ name: c.name, display_name: c.display_name }));
}

// ~/.agentlab/companions.json in each agent, read by the in-container `companion` command.
export async function companionLists(cfg: Cluster, plan: Plan): Promise<void> {
  for (const a of cfg.agents) {
    const home = `${a.path}/home`;
    const text = `${JSON.stringify(companionList(cfg, a), null, 1)}\n`;
    if (!isDir(home)) continue;
    try {
      if (withAgentFolder(home, '.agentlab', false, (f) => f.read('companions.json')) === text) continue;
    } catch {
      // no folder yet: written below
    }
    await plan.do(`update the companion list of ${a.id}`, null, () => {
      withAgentFolder(home, '.agentlab', true, (f) => {
        f.write('companions.json', text);
      });
    });
  }
}

export const SIGN_INS: [string, string][] = [
  ['.claude', '.credentials.json'],
  ['.codex', 'auth.json'],
];

// Whether this home has a Claude Code or Codex login (~/.claude.json counts only with oauthAccount).
export function signedIn(home: string): boolean {
  for (const [folder, name] of SIGN_INS) {
    try {
      if (withAgentFolder(home, folder, false, (f) => f.read(name)) !== null) return true;
    } catch {
      // no such folder
    }
  }
  const text = withAgentFolder(home, '', false, (f) => f.read('.claude.json', 16 * 2 ** 20));
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    return isObject(parsed) && Boolean(parsed['oauthAccount']);
  } catch {
    return false;
  }
}

// Mark an agent with existing AI sign-ins as onboarded; false when there is nothing to adopt.
export async function adopt(a: AgentCfg, plan: Plan): Promise<boolean> {
  const home = `${a.path}/home`;
  if (!isDir(home) || !signedIn(home)) return false;
  try {
    if (withAgentFolder(home, '.config/agent', false, (f) => f.exists('onboarded'))) return false;
  } catch {
    // no folder yet
  }
  await plan.do(`mark ${a.id} onboarded (it already has AI sign-ins)`, null, () => {
    withAgentFolder(home, '.config/agent', true, (f) => {
      f.write('onboarded', `${JSON.stringify({ at: stamp(true), by: 'agentctl adopt' })}\n`);
    });
  });
  return true;
}

export async function firewall(changed: string[], plan: Plan): Promise<void> {
  if (!changed.includes('firewall/agentlab.nft')) return;
  if (run(['systemctl', 'is-enabled', FIREWALL_UNIT], { check: false })[0] === 0) {
    await plan.do('load the firewall rules', ['systemctl', 'restart', FIREWALL_UNIT]);
  } else {
    warn(`${FIREWALL_UNIT} is not installed: agents are not firewalled until \`agentctl install\` runs`);
  }
}

export const HOST_SERVICES = ['agentlab-watch.service', 'agentlab-throttle.service'];

// When the host programs' code last changed: the newest source of apps/host and the packages it runs on.
export function codeChangedAt(folders: string[] = [join(REPO, 'apps', 'host'), join(REPO, 'packages')]): number {
  let newest = 0;
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (n === 'node_modules' || n === 'test' || n.endsWith('.test.ts')) continue;
      const p = join(dir, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (n.endsWith('.ts')) newest = Math.max(newest, st.mtimeMs / 1000);
    }
  };
  for (const f of folders) walk(f);
  return newest;
}

// When the unit last started (epoch), or null when it isn't running.
export function startedAt(unit: string): number | null {
  if (run(['systemctl', 'is-active', '-q', unit], { check: false })[0] !== 0) return null;
  const [rc, out] = run(['systemctl', 'show', '--timestamp=unix', '-p', 'ActiveEnterTimestamp', '--value', unit], {
    check: false,
  });
  return rc === 0 && out.trim().startsWith('@') ? Number(out.trim().slice(1)) : null;
}

// When the launcher switched `current` to the release this code runs from (git archive gives every file the commit's
// time, so file times can't tell a switch); null when this isn't the current release, e.g. a development checkout.
export function releaseSwitchedAt(release: string = install.RELEASE, repo: string = REPO): number | null {
  try {
    if (realpathSync(release) !== realpathSync(repo)) return null;
    return lstatSync(release).mtimeMs / 1000;
  } catch {
    return null;
  }
}

// Restart the watcher/throttle if they started before their code last changed.
export async function hostServices(
  plan: Plan,
  changed: number = releaseSwitchedAt() ?? codeChangedAt(),
): Promise<void> {
  for (const unit of HOST_SERVICES) {
    const since = startedAt(unit);
    if (since !== null && since < changed)
      await plan.do(`restart ${unit} onto its new code`, ['systemctl', 'restart', unit]);
  }
}

// The next HTTPS step; a known gap (the sign-in app deleted by hand) is a warning, HTTPS stays and apply carries on.
export async function finishHttps(cfg: Cluster, plan: Plan): Promise<void> {
  try {
    await cloudflare.finishHttps(cfg, plan);
  } catch (error) {
    if (!(error instanceof cloudflare.HttpsNotReady)) throw error;
    warn(`HTTPS is not ready: ${error.message}`);
  }
}

export async function apply(
  cfg: Cluster,
  configPath: string,
  dry = false,
  stack: string | null = null,
  build = false,
  only: ReadonlySet<string> | null = null,
  force = false,
): Promise<Applied> {
  const plan = new Plan(dry);
  if (!dry) needRoot('agentctl apply');
  say(`${dry ? 'Dry run: ' : ''}${cfg.name}: ${cfg.agents.length} agents, deploy via ${cfg.deploy}`);
  const access = cfg.auth.cloudflare;
  if (cfg.auth.mode === 'cloudflare-access' && !(access.team && access.audience)) {
    warn('Cloudflare Access is not set up yet, so the gate lets nobody in: run agentctl cloudflare setup');
  }
  const first = !exists(join(cfg.data, 'rendered', 'cluster.json'));
  const existing = first ? cfg.agents.filter((a) => isDir(`${a.path}/home`)) : [];
  await install.basePackages(plan); // before the disks: a conversion needs btrfs-progs
  await earlyoom.ensure(plan, install.aptInstall);
  await safeguards.ensure(cfg, plan, wslhost.isWsl());
  await folders(cfg, plan);
  if (!dry && cfg.seed.length) persistSeeds(cfg);
  const conversions: convert.Launch[] = [];
  // in the background: it stops nothing until its agents are idle
  for (const u of await disks.ensure(cfg, plan)) {
    const launched = await convert.start(cfg, u, plan, configPath);
    if (launched) conversions.push(launched);
  }
  for (const a of cfg.agents) await agentFiles(cfg, a, plan);
  await coreFiles(cfg, plan);
  if (only === null) await publicTunnel(cfg, plan);
  await queueFolders(cfg, plan);
  await docketFiles(cfg, plan);
  await accountsKeys(cfg, plan);
  for (const comp of cfg.companions) await companionFiles(cfg, comp, plan);
  await staleBridgeKeys(cfg, plan);
  await bridgedSeeds(cfg, plan); // before the agents' stacks deploy: their Accounts app reads it on start
  await channels.files(cfg, plan);
  await approvalKeys(cfg, plan); // after its channels keys folder
  await deploy.ensureNetworks(cfg, plan);
  const files = render.allFiles(cfg);
  const changed = await render.writeRendered(cfg, plan);
  await firewall(changed, plan);
  install.units(cfg, configPath, plan);
  await hostServices(plan);
  await hostagent.ensure(cfg, plan);
  await hostsfile.ensure([], plan);
  await wslhost.ensure(cfg, plan);
  await images.ensure(cfg, plan, build);
  const stacks = [...render.stacks(cfg)].filter(([name]) => !only || only.has(name));
  for (const [i, [name, [kind, key]]] of stacks.entries()) {
    progress({ done: i, total: stacks.length, item: name.replace(/^agentlab-/, '') });
    if (dry) {
      const why = deploy.whyDeploy(
        cfg,
        name,
        files.get(`compose/${name}/docker-compose.yml`) ?? '',
        force || name === stack,
      );
      if (why.kind === 'busy') say(`  ${why.skip()}`);
      if (why.deploys()) await plan.do(`deploy ${name}${why.note()}`);
      continue;
    }
    await rollout.deployStack(cfg, name, kind, key, plan, force || name === stack);
  }
  await companionLists(cfg, plan);
  for (const a of existing) await adopt(a, plan);
  await deploy.revive(cfg, plan, only ?? undefined);
  await deploy.connect(cfg, plan);
  await deploy.isolate(cfg, plan);
  let templates: Record<string, template.Result> = {};
  if (only === null) {
    await cloudflare.syncPeople(cfg, plan);
    await finishHttps(cfg, plan);
    deploy.orphans(cfg);
    templates = await template.updateAll(cfg, plan);
  }
  if (!dry && !changed.length) say('  rendered files unchanged');
  if (!dry && only === null) await health.waitReady(cfg);
  return { changed_files: changed, companion_templates: templates, conversions };
}
