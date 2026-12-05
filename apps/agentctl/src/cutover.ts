// The cutover of a companion that runs its own chat apps onto its person's channels service: same tokens, same WhatsApp
// session and device, same ids (each app becomes the companion's legacy channel, which hands up bare ids as before).
// Its own machine (CUTOVER), recorded step by step in <data>/state/channels-migration.json; a failed check rolls it
// back to the companion running its apps itself, on the same session. Runs at the end of apply, after the template
// merge, so the companion already runs the code that talks to the channels service.
import { adapter as registered, type ChannelsState, type ChatApp } from '@agentlab/cluster';
import { invoke } from '@agentlab/contracts';
import {
  Carry,
  CARRY_DIR,
  CHANNELS_PORT,
  channels as api,
  GOWA_PORT,
  type Channel,
  type ChannelStatus,
} from '@agentlab/contracts/channels';
import { COMPANION_PORT } from '@agentlab/contracts/hub-companion';
import { replaceFile } from '@agentlab/files/safe';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as channels from './channels.ts';
import * as config from './config.ts';
import type { Cluster, CompanionCfg } from './config.ts';
import { chatSettings, companionFacts, type CompanionFacts } from './db/sqlite.ts';
import * as deploy from './deploy.ts';
import * as images from './images.ts';
import { canMove, machine, moveTo } from './machine.ts';
import { queueFolders } from './queuefolders.ts';
import * as render from './render.ts';
import * as rollout from './rollout.ts';
import * as safe from './safeupdate.ts';
import * as template from './template.ts';
import {
  chown,
  clock,
  exists,
  Failed,
  isDir,
  isObject,
  loadJson,
  readText,
  run,
  say,
  stamp,
  str,
  warn,
  writeAtomic,
  Plan,
  type Sleep,
} from './util.ts';

export type Step =
  | 'pending'
  | 'refused'
  | 'recorded'
  | 'stopped'
  | 'moved'
  | 'started'
  | 'done'
  | 'rolling_back'
  | 'rolled_back'
  | 'rollback_failed';

// pending: checked nothing yet. recorded: the channels and the moved entry are in state/channels.json, secrets copied.
// stopped: the companion's own stack is down, its bridge gone. moved: the WhatsApp session is in the channel's folder.
// started: the channels stack and the companion are up. done: every check passed.
export const CUTOVER = machine<Step>('channels cutover', {
  pending: ['refused', 'recorded'],
  refused: [],
  recorded: ['stopped', 'rolling_back'],
  stopped: ['moved', 'rolling_back'],
  moved: ['started', 'rolling_back'],
  started: ['done', 'rolling_back'],
  done: ['rolling_back'], // the update failed after it: undone before its release goes back
  rolling_back: ['rolled_back', 'rollback_failed'],
  rolled_back: [],
  rollback_failed: ['rolling_back'],
});

export const CHAT_CODE = ['src/chat/']; // a checkout's own changes here must become channel features first
export const LIVE_WAIT_S = 120;
export const STOP_WAIT_S = 60;
const POLL_S = 3;

export interface Before {
  jid: string; // the linked WhatsApp device ('' when none was linked)
  slack: { team: string; user: string } | null;
  facts: CompanionFacts | null; // with the companion stopped
  rows: string; // checksum of the store rows its transports kept
  paused: string[];
  configured: string[]; // apps whose required secrets were there
}

export interface Attempt {
  companion: string;
  person: string;
  state: Step;
  release: string;
  at: string;
  channels: Record<string, string>; // app -> channel id
  state_file: string | null; // state/channels.json as it was ('' when there was none), for the rollback
  before: Before | null;
  after: Record<string, unknown>;
  steps: { state: Step; at: string; why: string }[];
  error: string;
}

export function recordPath(cfg: Cluster): string {
  return join(cfg.data, 'state', 'channels-migration.json');
}

// Where a rollback keeps the channels service's logs (stopping its stack removes its containers and their logs).
export function logsPath(cfg: Cluster, companion: string): string {
  return join(cfg.data, 'state', `channels-cutover-${companion}.log`);
}

// The last lines of each of the stack's containers' logs, kept at `path` (root's alone): '' when it had none.
function keepLogs(cfg: Cluster, stack: string, path: string): string {
  let text = '';
  for (const cid of deploy.containers(cfg, stack, undefined, true)) {
    const [, name] = run(['docker', 'inspect', '-f', '{{.Name}}', cid], { check: false });
    const [, out] = run(['docker', 'logs', '--timestamps', '--tail', '400', cid], { check: false });
    text += `== ${name.trim() || cid}\n${out}\n`;
  }
  if (!text) return '';
  writeAtomic(path, text, 0o600);
  return path;
}

export function load(cfg: Cluster): Record<string, Attempt> {
  const raw = loadJson(recordPath(cfg));
  const attempts = isObject(raw) && isObject(raw['attempts']) ? raw['attempts'] : {};
  return Object.fromEntries(Object.entries(attempts).filter((e): e is [string, Attempt] => isObject(e[1]))) as Record<
    string,
    Attempt
  >;
}

function save(cfg: Cluster, attempts: Record<string, Attempt>): void {
  mkdirSync(dirname(recordPath(cfg)), { recursive: true, mode: 0o700 });
  writeAtomic(recordPath(cfg), `${JSON.stringify({ attempts }, null, 1)}\n`, 0o600);
}

// The attempt moved to `to`, recorded at once: a crash leaves the state it reached.
function step(cfg: Cluster, a: Attempt, to: Step, why = ''): void {
  a.state = moveTo(CUTOVER, a.state, to);
  a.steps.push({ state: to, at: stamp(), why });
  if (why && (to === 'refused' || to === 'rolling_back' || to === 'rollback_failed')) a.error = why;
  const all = load(cfg);
  all[a.companion] = a;
  save(cfg, all);
}

// --- what is read, through `probe` so tests stand in for Docker, GOWA and Slack ------------------------------------

function gowaKeys(envFile: string): string {
  for (const line of (readText(envFile) ?? '').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0 && line.slice(0, at).trim() === 'APP_BASIC_AUTH') return line.slice(at + 1).trim();
  }
  return '';
}

export const probe = {
  // The image the stack's `service` container runs and when it was built, so a stale one shows in the update's output
  imageOf(cfg: Cluster, stack: string, service: string): string {
    const cid = deploy.containers(cfg, stack, service)[0];
    if (!cid) return 'no container';
    const [rc, out] = run(['docker', 'inspect', '-f', '{{.Image}}', cid], { check: false });
    if (rc) return 'an image docker could not name';
    const id = out.trim();
    const [, created] = run(['docker', 'image', 'inspect', '-f', '{{.Created}}', id], { check: false });
    return `image ${id.replace('sha256:', '').slice(0, 12)} built ${created.trim().slice(0, 19) || 'at an unknown time'}`;
  },
  // The last `n` lines the stack's `service` container logged (stdout and stderr), for the update's output on a failure
  lastLines(cfg: Cluster, stack: string, service: string, n: number): string[] {
    const cid = deploy.containers(cfg, stack, service, true)[0];
    if (!cid) return [];
    const [, out] = run(['docker', 'logs', '--tail', String(n), cid], { check: false });
    return out.split('\n').filter(Boolean).slice(-n);
  },
  // GOWA's own view of `device` in `container`: its linked JID ('' when not logged in), or why it can't say
  gowaJid(container: string, envFile: string, device: string): { jid: string } | { error: string } {
    const auth = Buffer.from(gowaKeys(envFile)).toString('base64');
    const [rc, out] = run(
      [
        'docker',
        'exec',
        container,
        'wget',
        '-qO-',
        '--header',
        `Authorization: Basic ${auth}`,
        '--header',
        `X-Device-Id: ${device}`,
        `http://127.0.0.1:${GOWA_PORT}/app/status`,
      ],
      { check: false, timeout: 20 },
    );
    if (rc) return { error: `GOWA did not answer (${out.trim().slice(-200) || `exit ${rc}`})` };
    try {
      const parsed: unknown = JSON.parse(out);
      const results = isObject(parsed) && isObject(parsed['results']) ? parsed['results'] : {};
      return { jid: results['is_logged_in'] ? str(results['jid']) : '' };
    } catch {
      return { error: `GOWA answered something else: ${out.slice(0, 200)}` };
    }
  },
  // Slack's auth.test with the bot token in `secrets`: its team and bot user
  async slackIdentity(secrets: string): Promise<{ team: string; user: string } | { error: string }> {
    const token = (readText(join(secrets, 'bot-token.txt')) ?? '').trim();
    const base = (readText(join(secrets, 'api-url.txt')) ?? '').trim() || 'https://slack.com/api/';
    try {
      const res = await fetch(`${base.replace(/\/?$/, '/')}auth.test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
      const body: unknown = await res.json();
      if (!isObject(body) || !body['ok'])
        return { error: `auth.test: ${isObject(body) ? str(body['error']) : res.status}` };
      return { team: str(body['team_id']), user: str(body['user_id']) };
    } catch (error) {
      return { error: `auth.test: ${(error as Error).message}` };
    }
  },
  // The channels service's address on the person's network, '' when its container isn't there
  serviceBase(cfg: Cluster, who: string): string {
    const cid = deploy.containers(cfg, channels.stackName(who), 'channels')[0];
    if (!cid) return '';
    const net = channels.networkOf(who);
    const [rc, out] = run(
      ['docker', 'inspect', '-f', `{{(index .NetworkSettings.Networks "${net}").IPAddress}}`, cid],
      {
        check: false,
      },
    );
    const ip = out.trim();
    return rc === 0 && ip && ip !== '<no value>' ? `http://${ip}:${CHANNELS_PORT}` : '';
  },
  // Failed jobs on the person's channels queue (BullMQ's `failed` sets of the companion's and its channels' queues)
  failedJobs(cfg: Cluster, who: string, queues: string[]): number {
    const cid = deploy.containers(cfg, channels.stackName(who), 'queue')[0];
    if (!cid) return -1;
    let n = 0;
    for (const q of queues) {
      const [rc, out] = run(
        ['docker', 'exec', cid, 'valkey-cli', '-s', render.QUEUE_SOCKET, 'zcard', `agentlab:${q}:failed`],
        {
          check: false,
        },
      );
      if (rc) return -1;
      n += Number(out.trim()) || 0;
    }
    return n;
  },
  // A container's state: running and not restarting, and its health when it has a check
  containerOk(cid: string): string {
    const [rc, out] = run(
      [
        'docker',
        'inspect',
        '-f',
        '{{.State.Status}} {{.State.Restarting}} {{if .State.Health}}{{.State.Health.Status}}{{end}}',
        cid,
      ],
      {
        check: false,
      },
    );
    if (rc) return 'gone';
    const [status = '', restarting = '', health = ''] = out.trim().split(' ');
    if (status !== 'running' || restarting === 'true') return status || 'unknown';
    return health === 'unhealthy' ? 'unhealthy' : '';
  },
  facts: companionFacts,
  settings: chatSettings,
};

// --- the plan for one companion ------------------------------------------------------------------------------------

export function channelId(comp: CompanionCfg, app: string): string {
  return `${comp.name}-${app}`;
}

function oldSecrets(cfg: Cluster, comp: CompanionCfg): string {
  return join(cfg.data, 'secrets', 'companions', comp.name);
}

function companionData(cfg: Cluster, comp: CompanionCfg): string {
  return join(cfg.data, 'companions', comp.name);
}

function oldStack(comp: CompanionCfg): string {
  return `agentlab-companion-${comp.name}`;
}

// Every chat app's files the companion has: required and optional, as the registry names them.
function secretFiles(app: ChatApp): string[] {
  const s = registered(app).secrets;
  return [...new Set([...s.required, ...s.optional, ...(s.owner ? [s.owner] : [])])];
}

function configured(cfg: Cluster, comp: CompanionCfg, app: ChatApp): boolean {
  return registered(app).secrets.required.every((f) => exists(join(oldSecrets(cfg, comp), f)));
}

function rowsSum(rows: Record<string, string>): string {
  const h = createHash('sha256');
  for (const key of Object.keys(rows).sort()) h.update(`${key}\u0000${rows[key]}\u0000`);
  return h.digest('hex');
}

function storePrefixes(comp: CompanionCfg): string[] {
  return comp.apps.map((app) => registered(app).storeKeys).filter(Boolean);
}

function storeRows(cfg: Cluster, comp: CompanionCfg): CompanionFacts | null {
  const db = join(companionData(cfg, comp), 'companion.db');
  if (!exists(db)) return null;
  const facts = probe.facts(db, '');
  for (const prefix of storePrefixes(comp)) Object.assign(facts.rows, probe.facts(db, prefix).rows);
  return facts;
}

// The companions that still run their own chat apps.
export function pending(cfg: Cluster): CompanionCfg[] {
  return cfg.companions.filter((c) => c.apps.length && !channels.movedOf(cfg, c));
}

// The state file with this companion's apps as its legacy channels, its home app first (and its channel the default).
export function withChannels(
  cfg: Cluster,
  comp: CompanionCfg,
  home: string,
  features: Record<string, Record<string, unknown>>,
): ChannelsState {
  const state = config.loadChannels(cfg.data);
  const who = channels.personOf(cfg, comp);
  const apps = [...comp.apps].sort((a, b) => Number(b === home) - Number(a === home));
  const made = apps.map((app): Channel => {
    const trigger = features[app]?.['trigger'];
    return {
      id: channelId(comp, app),
      app,
      owner: who,
      label: registered(app).name,
      attach: [
        {
          companion: comp.name,
          name: comp.display_name,
          default: true,
          triggers: typeof trigger === 'string' && /^\/[\p{L}\p{N}_-]{1,30}$/u.test(trigger) ? [trigger] : [],
          access: [],
          hooks: `http://companion-${comp.name}:${COMPANION_PORT}`,
        },
      ],
    };
  });
  const legacy = Object.fromEntries(apps.map((app) => [app, channelId(comp, app)]));
  return {
    channels: [...state.channels, ...made],
    moved: [...state.moved.filter((m) => m['companion'] !== comp.name), { companion: comp.name, legacy }],
  };
}

// Why the companion can't be moved now ('' when it can), read only.
// `ahead`: a dry run, before the update merges the template that brings the channels code into the checkout.
export async function refusal(
  cfg: Cluster,
  comp: CompanionCfg,
  merged: template.Result | undefined,
  ahead = false,
): Promise<string> {
  for (const app of comp.apps) {
    const id = channelId(comp, app);
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) return `its channel id ${id} would be too long`;
    if (cfg.channels.some((c) => c.id === id)) return `a channel ${id} already exists`;
  }
  if (merged && !['merged', 'up-to-date'].includes(merged.result))
    return `its checkout did not take the template update (${merged.result}: ${merged.detail})`;
  const own = await template.ownChanges(cfg, comp, CHAT_CODE);
  if (typeof own === 'string') return `its checkout can't be read (${own})`;
  if (own.length)
    return (
      `its checkout changed ${own.join(', ')} itself: its agent ports those changes as channel features first ` +
      '(the companion keeps running its own apps until then)'
    );
  if (!ahead && !exists(join(render.companionCheckout(cfg, comp), 'src', 'chat', 'service.ts')))
    return 'its checkout does not have the channels code yet (src/chat/service.ts)';
  if (comp.apps.includes('whatsapp') && isDir(render.whatsappData(cfg, comp))) {
    const target = channels.sessionOf(cfg, channels.personOf(cfg, comp), channelId(comp, 'whatsapp'));
    if (exists(target) && (!isDir(target) || readdirSync(target).length)) return `${target} already holds something`;
    if (statSync(render.whatsappData(cfg, comp)).dev !== statSync(cfg.data).dev)
      return `${render.whatsappData(cfg, comp)} is on another filesystem than ${cfg.data}: it can't be moved in one step`;
  }
  return '';
}

// The identities to keep, read before anything changes: the linked WhatsApp device and the Slack app's team and bot.
async function identities(cfg: Cluster, comp: CompanionCfg): Promise<Pick<Before, 'jid' | 'slack'> | string> {
  let jid = '';
  if (comp.apps.includes('whatsapp') && isDir(render.whatsappData(cfg, comp))) {
    const cid = deploy.containers(cfg, oldStack(comp), 'whatsapp')[0];
    if (!cid) return "its WhatsApp bridge isn't running, so its linked device can't be recorded";
    const got = probe.gowaJid(cid, render.whatsappSecret(cfg, comp), comp.name);
    if ('error' in got) return `its WhatsApp bridge: ${got.error}`;
    jid = got.jid;
  }
  let slack: Before['slack'] = null;
  if (comp.apps.includes('slack') && configured(cfg, comp, 'slack')) {
    const got = await probe.slackIdentity(oldSecrets(cfg, comp));
    if ('error' in got) return `Slack: ${got.error}`;
    slack = got;
  }
  return { jid, slack };
}

// --- the cutover ---------------------------------------------------------------------------------------------------

const moved = new Set<string>(); // companions this process moved: an update that fails after undoes them

async function waitGone(cfg: Cluster, stack: string, sleep: Sleep): Promise<boolean> {
  for (let waited = 0; waited <= STOP_WAIT_S; waited += POLL_S) {
    if (!deploy.containers(cfg, stack).length) return true;
    await sleep(POLL_S);
  }
  return false;
}

function copySecrets(cfg: Cluster, comp: CompanionCfg): void {
  for (const app of comp.apps) {
    const to = channels.secretsOf(cfg, channelId(comp, app));
    mkdirSync(to, { recursive: true, mode: 0o700 });
    chown(to, channels.CHANNELS_UID);
    for (const f of secretFiles(app)) {
      const from = join(oldSecrets(cfg, comp), f);
      // a copy an earlier attempt left of a file the companion no longer has goes: the channel has what it has
      if (!exists(from)) {
        rmSync(join(to, f), { force: true });
        continue;
      }
      copyFileSync(from, join(to, f)); // the same bytes; the original stays
      // the bridge reads its keys through the companions' group, the service as their owner
      const bridge = f === registered('whatsapp').secrets.token;
      chown(join(to, f), channels.CHANNELS_UID, bridge ? render.GOWA_UID : channels.CHANNELS_UID);
      chmodSync(join(to, f), bridge ? 0o640 : 0o600);
    }
  }
}

function writeCarry(cfg: Cluster, comp: CompanionCfg, who: string, rows: Record<string, string>): string {
  const dir = join(channels.dataDir(cfg, who), CARRY_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chown(dir, channels.CHANNELS_UID);
  let sum = '';
  // one file for every channel, empty for an app that keeps no rows: taking it over starts the channel afresh
  for (const app of comp.apps) {
    const prefix = registered(app).storeKeys;
    const mine = prefix ? Object.fromEntries(Object.entries(rows).filter(([k]) => k.startsWith(prefix))) : {};
    const store: Record<string, unknown> = Object.fromEntries(
      Object.entries(mine).map(([k, v]) => [k, JSON.parse(v) as unknown]),
    );
    // the same GOWA device the companion's own bridge linked, so the phone stays linked
    if (app === 'whatsapp') store['wa:device'] = comp.name;
    const carry: Carry = { channel: channelId(comp, app), store };
    const path = join(dir, `${carry.channel}.json`);
    writeAtomic(path, `${JSON.stringify(Carry.parse(carry))}\n`, 0o600, {
      uid: channels.CHANNELS_UID,
      gid: channels.CHANNELS_UID,
    });
    sum += rowsSum(mine);
  }
  return sum;
}

function carryLeft(cfg: Cluster, comp: CompanionCfg, who: string): string[] {
  const dir = join(channels.dataDir(cfg, who), CARRY_DIR);
  const mine = new Set(comp.apps.map((app) => `${channelId(comp, app)}.json`));
  return isDir(dir) ? readdirSync(dir).filter((f) => mine.has(f)) : [];
}

// What the service and the bridges say after the start, once every channel settled; '' when all is as before.
async function checks(cfg: Cluster, comp: CompanionCfg, a: Attempt, sleep: Sleep): Promise<string> {
  const before = a.before;
  if (!before) return 'nothing was recorded before';
  const who = a.person;
  const keys = channels.keysDir(cfg, who);
  const control = (readText(join(keys, 'control.key')) ?? '').trim();
  const mine = (readText(channels.companionKey(cfg, who, comp.name)) ?? '').trim();
  const want = (app: string): ChannelStatus['state'] =>
    !before.configured.includes(app) ? 'unconfigured' : before.paused.includes(app) ? 'paused' : 'live';
  let states: ChannelStatus[] = [];
  let why = 'the channels service did not answer';
  let said = '';
  for (let waited = 0; waited <= LIVE_WAIT_S; waited += POLL_S) {
    if (waited && why !== said) {
      say(`  ${comp.name}: after ${waited}s: ${why}`);
      said = why;
    }
    const base = probe.serviceBase(cfg, who);
    if (base) {
      try {
        states = await invoke(
          api.list,
          {},
          { base, headers: { authorization: `Bearer ${control}` }, timeoutMs: 10_000 },
        );
        const off = comp.apps.filter((app) => states.find((s) => s.id === a.channels[app])?.state !== want(app));
        why = off
          .map((app) => {
            const s = states.find((x) => x.id === a.channels[app]);
            const detail = s?.detail ? ` (${s.detail})` : '';
            return `${a.channels[app]} is ${s?.state ?? 'missing'}${detail}, not ${want(app)}`;
          })
          .join('; ');
        if (!off.length) break;
      } catch (error) {
        why = `the channels service: ${(error as Error).message}`;
      }
    }
    await sleep(POLL_S);
  }
  a.after['states'] = Object.fromEntries(states.map((s) => [s.id, s.state]));
  if (why) return why;
  const base = probe.serviceBase(cfg, who);
  if (before.jid) {
    const cid = deploy.containers(cfg, channels.stackName(who), `gowa-${a.channels['whatsapp']}`)[0] ?? '';
    const got = probe.gowaJid(
      cid,
      join(channels.secretsOf(cfg, a.channels['whatsapp'] ?? ''), 'whatsapp-gowa.env'),
      comp.name,
    );
    const linked = 'jid' in got ? got.jid : got.error;
    a.after['jid'] = linked;
    if (!('jid' in got) || got.jid !== before.jid)
      return `WhatsApp is linked as ${linked || 'nobody'}, not ${before.jid}`;
  }
  if (before.slack && !before.paused.includes('slack')) {
    try {
      const got = await invoke(
        api.query,
        { channel: a.channels['slack'] ?? '', query: { op: 'slackApi', method: 'auth.test', args: {}, owner: false } },
        { base, headers: { authorization: `Bearer ${mine}` }, timeoutMs: 15_000 },
      );
      const answer = isObject(got.result) ? got.result : {};
      a.after['slack'] = { team: str(answer['team_id']), user: str(answer['user_id']) };
      if (str(answer['team_id']) !== before.slack.team || str(answer['user_id']) !== before.slack.user)
        return `Slack answers as ${str(answer['team_id'])}/${str(answer['user_id'])}, not ${before.slack.team}/${before.slack.user}`;
    } catch (error) {
      return `Slack through the channels service: ${(error as Error).message}`;
    }
  }
  const left = carryLeft(cfg, comp, who);
  if (left.length) return `the channels service did not take over ${left.join(', ')}`;
  const after = storeRows(cfg, comp);
  if (before.facts && after) {
    a.after['facts'] = { tasks: after.tasks, items: after.items, rows: rowsSum(after.rows) };
    if (after.tasks < before.facts.tasks || after.items < before.facts.items)
      return `companion.db has ${after.tasks} tasks and ${after.items} items, fewer than ${before.facts.tasks} and ${before.facts.items}`;
    if (rowsSum(after.rows) !== before.rows) return "companion.db's transport rows changed";
  }
  const queues = [`channel-in.${comp.name}`, ...Object.values(a.channels).map((id) => `channel-out.${id}`)];
  const failed = probe.failedJobs(cfg, who, queues);
  a.after['failed_jobs'] = failed;
  if (failed) return failed < 0 ? "the channels queue can't be read" : `${failed} failed jobs on the channels queues`;
  for (const [stack, service] of [
    [channels.stackName(who), 'channels'],
    [oldStack(comp), 'companion'],
  ] as const) {
    const cid = deploy.containers(cfg, stack, service)[0];
    const bad = cid ? probe.containerOk(cid) : 'not running';
    if (bad) return `${stack} ${service} is ${bad}`;
  }
  return '';
}

export interface Options {
  configPath: string;
  sleep?: Sleep;
  templates?: Record<string, template.Result>;
}

// Move every companion that still runs its own chat apps; the cluster as it is after.
export async function moveAll(cfg: Cluster, plan: Plan, opts: Options): Promise<Cluster> {
  const sleep = opts.sleep ?? clock.sleep;
  let now = cfg;
  if (!plan.dry) now = await recover(now, plan, opts);
  for (const comp of pending(now)) now = await one(now, comp, plan, opts, sleep);
  return now;
}

// One companion's cutover; on any failed check its rollback, then Failed saying so.
async function one(cfg: Cluster, comp: CompanionCfg, plan: Plan, opts: Options, sleep: Sleep): Promise<Cluster> {
  const release = safe.currentRelease();
  const last = load(cfg)[comp.name];
  if (last?.state === 'rolled_back' && last.release === release) {
    say(
      `  ${comp.name}: its channels cutover was rolled back on this release (${last.error}); it is tried again on the next`,
    );
    return cfg;
  }
  const who = channels.personOf(cfg, comp);
  const why = await refusal(cfg, comp, opts.templates?.[comp.name]);
  const known = why || (await identities(cfg, comp));
  if (typeof known === 'string') {
    warn(`${comp.name} stays on its own ${comp.apps.join(' and ')}: ${known}`);
    if (!plan.dry) {
      const a = fresh(comp, who, release);
      step(cfg, a, 'refused', known);
    }
    return cfg;
  }
  const appNames = comp.apps.map((app) => registered(app).name).join(' and ');
  if (plan.dry) {
    await plan.do(
      `move ${comp.name}'s ${appNames} onto ${channels.stackName(who)} (same tokens, same WhatsApp device; ` +
        `${comp.name} restarts once)`,
    );
    return cfg;
  }
  const a = fresh(comp, who, release);
  a.channels = Object.fromEntries(comp.apps.map((app) => [app, channelId(comp, app)]));
  a.state_file = readText(config.channelsFile(cfg.data)) ?? '';
  const settings = exists(join(companionData(cfg, comp), 'config.db'))
    ? probe.settings(join(companionData(cfg, comp), 'config.db'))
    : { home: '', paused: [], features: {} };
  a.before = {
    ...known,
    facts: null,
    rows: '',
    paused: settings.paused.filter((app) => comp.apps.includes(app as ChatApp)),
    configured: comp.apps.filter((app) => configured(cfg, comp, app)),
  };
  say(`  ${comp.name}: moving its ${appNames} onto ${channels.stackName(who)}`);
  let after = cfg;
  try {
    step(cfg, a, 'recorded'); // first: a rollback from here on restores the state file
    config.saveChannels(cfg.data, withChannels(cfg, comp, settings.home || comp.apps[0] || '', settings.features));
    copySecrets(cfg, comp);
    after = config.load(opts.configPath, false);
    // everything that takes time before the companion stops: its gap is only the stop, the move and the start
    await images.ensure(after, plan);
    await channels.files(after, plan);
    await queueFolders(after, plan); // the channels queue's, before its stack: Docker would make it as root
    await deploy.ensureNetworks(after, plan);

    // stopped by its compose file as it still is (the new one has no bridge to stop), the bridge then removed
    await deploy.stop(cfg, oldStack(comp), plan);
    if (!(await waitGone(cfg, oldStack(comp), sleep))) throw new Failed(`${oldStack(comp)} did not stop`);
    // Coolify may remove the stopped bridge itself meanwhile: what counts is that none is left, checked below
    for (const cid of deploy.containers(cfg, oldStack(comp), 'whatsapp', true)) {
      run(['docker', 'rm', cid], { check: false });
    }
    if (deploy.containers(cfg, oldStack(comp), 'whatsapp', true).length)
      throw new Failed("the companion's own WhatsApp bridge is still there");
    await render.writeRendered(after, plan);
    const facts = storeRows(cfg, comp);
    a.before.facts = facts ? { tasks: facts.tasks, items: facts.items, rows: {} } : null;
    a.before.rows = facts ? rowsSum(facts.rows) : '';
    const carried = writeCarry(cfg, comp, who, facts?.rows ?? {});
    a.after['carried'] = carried;
    step(cfg, a, 'stopped');

    if (comp.apps.includes('whatsapp') && isDir(render.whatsappData(cfg, comp))) {
      const to = channels.sessionOf(after, who, channelId(comp, 'whatsapp'));
      mkdirSync(dirname(to), { recursive: true });
      if (isDir(to)) rmdirSync(to); // the empty folder apply made for it (anything in it stops the move)
      replaceFile(render.whatsappData(cfg, comp), to);
    }
    step(cfg, a, 'moved');

    await rollout.deployStack(after, channels.stackName(who), 'channels', who, plan, true);
    await rollout.deployStack(after, oldStack(comp), 'companion', comp.name, plan, true);
    await pauseAgain(after, a, sleep);
    step(cfg, a, 'started');
    say(`  ${comp.name}: ${channels.stackName(who)} runs ${probe.imageOf(after, channels.stackName(who), 'channels')}`);

    const bad = await checks(after, comp, a, sleep);
    if (bad) throw new Failed(bad);
    step(cfg, a, 'done');
    moved.add(comp.name);
    say(`  ${comp.name}: ${appNames} now through ${channels.stackName(who)}; same identities, nothing lost`);
    return after;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const back = await rollBack(cfg, comp, a, reason, plan, opts, sleep);
    throw new Failed(`${comp.name}'s channels cutover failed (${reason}); ${back}`);
  }
}

function fresh(comp: CompanionCfg, who: string, release: string): Attempt {
  return {
    companion: comp.name,
    person: who,
    state: 'pending',
    release,
    at: stamp(),
    channels: {},
    state_file: null,
    before: null,
    after: {},
    steps: [{ state: 'pending', at: stamp(), why: '' }],
    error: '',
  };
}

// An app the companion had paused stays paused: its channel too.
async function pauseAgain(cfg: Cluster, a: Attempt, sleep: Sleep): Promise<void> {
  const paused = a.before?.paused ?? [];
  if (!paused.length) return;
  const control = (readText(join(channels.keysDir(cfg, a.person), 'control.key')) ?? '').trim();
  for (let waited = 0; waited <= LIVE_WAIT_S; waited += POLL_S) {
    const base = probe.serviceBase(cfg, a.person);
    if (base) {
      for (const app of paused) {
        await invoke(
          api.control,
          { channel: a.channels[app] ?? '', event: 'PAUSE' },
          { base, headers: { authorization: `Bearer ${control}` }, timeoutMs: 10_000 },
        );
      }
      return;
    }
    await sleep(POLL_S);
  }
  throw new Failed('the channels service never came up to pause the paused apps again');
}

// Back to the companion running its own apps on the same session: stop the channels stack, the session back, the
// state file as it was, the companion's own stack again; then the bridge must be linked as before. Says what it did.
async function rollBack(
  cfg: Cluster,
  comp: CompanionCfg,
  a: Attempt,
  why: string,
  plan: Plan,
  opts: Options,
  sleep: Sleep,
): Promise<string> {
  if (canMove(CUTOVER, a.state, 'rolling_back')) step(cfg, a, 'rolling_back', why);
  else if (a.state === 'pending') {
    step(cfg, a, 'refused', why); // nothing was changed yet
    return 'nothing had changed';
  }
  const who = a.person;
  try {
    const logs = keepLogs(cfg, channels.stackName(who), logsPath(cfg, comp.name));
    if (logs) a.after['logs'] = logs;
    for (const line of probe.lastLines(cfg, channels.stackName(who), 'channels', 20)) say(`    | ${line}`);
    await deploy.stop(cfg, oldStack(comp), plan);
    if (deploy.containers(cfg, channels.stackName(who)).length) await deploy.stop(cfg, channels.stackName(who), plan);
    if (!(await waitGone(cfg, channels.stackName(who), sleep)))
      throw new Failed(`${channels.stackName(who)} did not stop`);
    if (!(await waitGone(cfg, oldStack(comp), sleep))) throw new Failed(`${oldStack(comp)} did not stop`);
    const session = render.whatsappData(cfg, comp);
    const there = channels.sessionOf(cfg, who, channelId(comp, 'whatsapp'));
    if (isDir(there) && !exists(session)) replaceFile(there, session);
    else if (isDir(there) && exists(session) && readdirSync(there).length)
      throw new Failed(
        `both ${session} and ${there} hold a WhatsApp session: left as they are for a person to look at`,
      );
    for (const f of carryLeft(cfg, comp, who)) rmSync(join(channels.dataDir(cfg, who), CARRY_DIR, f));
    if (a.state_file === '') rmSync(config.channelsFile(cfg.data), { force: true });
    else if (a.state_file !== null) writeAtomic(config.channelsFile(cfg.data), a.state_file, 0o600);
    const back = config.load(opts.configPath, false);
    await render.writeRendered(back, plan);
    await rollout.deployStack(back, oldStack(comp), 'companion', comp.name, plan, true);
    const jid = a.before?.jid ?? '';
    if (jid) {
      let got = '';
      for (let waited = 0; waited <= LIVE_WAIT_S; waited += POLL_S) {
        const cid = deploy.containers(back, oldStack(comp), 'whatsapp')[0];
        const r = cid ? probe.gowaJid(cid, render.whatsappSecret(back, comp), comp.name) : { error: 'not running' };
        got = 'jid' in r ? r.jid : r.error;
        if (got === jid) break;
        await sleep(POLL_S);
      }
      if (got !== jid) throw new Failed(`the companion's own bridge is linked as ${got || 'nobody'}, not ${jid}`);
    }
    step(cfg, a, 'rolled_back');
    moved.delete(comp.name);
    const kept = typeof a.after['logs'] === 'string' ? `; the channels service's logs are in ${a.after['logs']}` : '';
    return `rolled back: ${comp.name} runs its own ${comp.apps.join(' and ')} again, on the same session${kept}`;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    step(cfg, a, 'rollback_failed', reason);
    return `and its rollback failed too (${reason}): look at ${recordPath(cfg)}`;
  }
}

// A cutover a crash cut short (or whose rollback failed) is rolled back before anything else.
async function recover(cfg: Cluster, plan: Plan, opts: Options): Promise<Cluster> {
  for (const a of Object.values(load(cfg))) {
    if (!['recorded', 'stopped', 'moved', 'started', 'rolling_back', 'rollback_failed'].includes(a.state)) continue;
    const comp = cfg.companions.find((c) => c.name === a.companion);
    if (!comp) continue;
    const why = `interrupted at ${a.state}`;
    warn(`${a.companion}'s channels cutover was ${why}: rolling it back first`);
    if (a.state === 'rolling_back') a.state = 'rollback_failed'; // a crash mid-rollback: it runs again
    await rollBack(cfg, comp, a, why, plan, opts, clock.sleep);
  }
  return config.load(opts.configPath, false);
}

// The update failed after this run moved companions: they go back before the release does (the release before
// doesn't know the channels service).
export async function undoThisRun(cfg: Cluster, configPath: string, why: string): Promise<string[]> {
  const out: string[] = [];
  const plan = new Plan(false);
  for (const name of Array.from(moved)) {
    // a copy: rolling back takes the name out of the set
    const a = load(cfg)[name];
    const comp = cfg.companions.find((c) => c.name === name);
    if (!a || !comp || a.state !== 'done') continue;
    out.push(await rollBack(cfg, comp, a, `the update failed after it: ${why}`, plan, { configPath }, clock.sleep));
  }
  return out;
}

// For `agentctl update --dry-run`: what the cutover would do on this cluster, read only.
export async function preview(cfg: Cluster): Promise<string[]> {
  const out: string[] = [];
  for (const comp of pending(cfg)) {
    const who = channels.personOf(cfg, comp);
    const why = await refusal(cfg, comp, undefined, true);
    const known = why || (await identities(cfg, comp));
    const names = comp.apps.map((app) => registered(app).name).join(' and ');
    if (typeof known === 'string') out.push(`channels: ${comp.name} stays on its own ${names}: ${known}`);
    else {
      const ids = comp.apps.map((app) => channelId(comp, app)).join(', ');
      const device = known.jid ? `WhatsApp device ${known.jid} kept` : 'no WhatsApp device linked';
      const slack = known.slack ? `Slack ${known.slack.team}/${known.slack.user} kept` : 'no Slack app';
      out.push(
        `channels: ${comp.name}'s ${names} move onto ${channels.stackName(who)} as ${ids} (${device}; ${slack}; ` +
          `after its template update its own stack stops, the session moves, ${comp.name} restarts once; any ` +
          'failed check rolls it back)',
      );
    }
  }
  if (!out.length) out.push('channels: no companion runs its own chat apps any more');
  return out;
}
