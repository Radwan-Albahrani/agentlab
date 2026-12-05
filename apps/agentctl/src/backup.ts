// Nightly backups (the host's `backup` job runs `agentctl backup run`): agents' T3 and companion databases, the
// WhatsApp sessions, Docket's database, every stack's queue (a snapshot of each), hub state and the config.
import { copyFileSync, cpSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import * as channels from './channels.ts';
import * as config from './config.ts';
import type { Cluster } from './config.ts';
import { vacuumInto } from './db/sqlite.ts';
import * as deploy from './deploy.ts';
import * as queues from './queues.ts';
import * as render from './render.ts';
import { AGENT_UID, chown, errorText, exists, Failed, isDir, Needs, needRoot, Plan, run, say } from './util.ts';

export const DB_SUFFIXES = ['.sqlite', '.sqlite3', '.db'];
export const BUSY_S = 30; // how long a locked database may hold up its copy before it's reported as failed
export const AGENT_QUEUE_DIR = '.local/state/agent/queue'; // in the agent's home: its queue's files

// What `backup run` reports.
export interface Done {
  date: string;
  databases: number;
  queues: number;
  pruned: string[];
}

// One day's backup, as `backup list` reports it.
export interface Backup {
  date: string;
  bytes: number;
  agents: string[];
}

export function root(cfg: Cluster): string {
  return `${cfg.data}/backups`;
}

// Every database file under `base` (relative paths), skipping caches and empty files.
export function databases(base: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      let st;
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (!['node_modules', '.git', 'cache', 'Cache'].includes(name)) walk(path);
      } else if (DB_SUFFIXES.some((x) => name.endsWith(x)) && st.size > 0) {
        // an empty file holds no data; T3's server-owner.sqlite is one, write-locked while t3 serve runs
        out.push(relative(base, path));
      }
    }
  };
  walk(base);
  return out.sort();
}

export function t3Root(cfg: Cluster, agentId: string): string {
  return `${config.agent(cfg, agentId).path}/home/.t3`;
}

// A consistent copy of `src` at `dst`, or an error saying why not.
export function copyDb(src: string, dst: string, busyS: number = BUSY_S): void {
  mkdirSync(dirname(dst), { recursive: true });
  const tmp = `${dst}.tmp`;
  rmSync(tmp, { force: true });
  try {
    vacuumInto(src, tmp, busyS);
  } catch (error) {
    rmSync(tmp, { force: true });
    if (/locked|busy/i.test(errorText(error))) throw new Failed(`database is locked (gave up after ${busyS} s)`);
    throw error;
  }
  run(['mv', '-f', '--', tmp, dst]);
}

export function day(at: Date = new Date()): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

// The queues on the host's side of each stack: [label, socket, its folder].
export function queueSources(cfg: Cluster): [string, string, string][] {
  return render.queues(cfg).map(({ name }) => {
    const dir = render.queueDir(cfg, name);
    return [name, `${dir}/valkey.sock`, dir];
  });
}

async function snapshotQueue(cfg: Cluster, name: string, socket: string): Promise<void> {
  if (name.startsWith('agent-')) {
    // the agent's queue lives in its container: asked from there
    const id = name.slice('agent-'.length);
    const cid = deploy.containers(cfg, `agentlab-agent-${id}`, 'agent')[0];
    if (!cid) throw new Failed('its container is not running');
    const ask = (...args: string[]): string =>
      run(['docker', 'exec', '-u', 'agent', cid, 'valkey-cli', '-s', render.AGENT_QUEUE_SOCKET, ...args], {
        timeout: 30,
      })[1].trim();
    const before = ask('LASTSAVE');
    ask('BGSAVE');
    for (let i = 0; i < 240; i++) {
      if (ask('LASTSAVE') !== before) return;
      await Bun.sleep(500);
    }
    throw new Failed('the snapshot did not finish within 120 s');
  }
  await queues.snapshot(socket);
}

export async function runBackup(cfg: Cluster, configPath: string, today: Date = new Date()): Promise<Done> {
  needRoot('agentctl backup run');
  const date = day(today);
  const dest = `${root(cfg)}/${date}`;
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  let copied = 0;
  const failed: string[] = [];
  const sources: [string, string][] = [
    ...cfg.agents.map((a): [string, string] => [`agents/${a.id}`, t3Root(cfg, a.id)]),
    ...cfg.companions.map((c): [string, string] => [`companions/${c.name}`, `${cfg.data}/companions/${c.name}`]),
    // a WhatsApp channel's session: a restore keeps the phone linked
    ...cfg.channels
      .filter((c) => c.app === 'whatsapp')
      .map((c): [string, string] => [`whatsapp/${c.id}`, channels.sessionOf(cfg, c.owner, c.id)]),
    ['docket', `${cfg.data}/docket`],
  ];
  for (const [name, base] of sources) {
    for (const rel of isDir(base) ? databases(base) : []) {
      try {
        copyDb(join(base, rel), join(dest, name, rel));
        copied++;
      } catch (error) {
        failed.push(`${name}/${rel}: ${errorText(error)}`);
      }
    }
  }
  let snapshots = 0;
  const queueList: [string, string, string][] = [
    ...queueSources(cfg),
    ...cfg.agents.map((a): [string, string, string] => [`agent-${a.id}`, '', `${a.path}/home/${AGENT_QUEUE_DIR}`]),
  ];
  for (const [name, socket, dir] of queueList) {
    if (!isDir(dir) || (socket && !exists(socket))) continue;
    try {
      await snapshotQueue(cfg, name, socket);
      const target = join(dest, 'queues', name, 'dump.rdb');
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(dir, 'dump.rdb'), target);
      snapshots++;
    } catch (error) {
      failed.push(`queues/${name}: ${errorText(error)}`);
    }
  }
  copyFileSync(configPath, `${dest}/cluster.toml`);
  const hubState = `${cfg.data}/hub/data`;
  if (isDir(hubState)) cpSync(hubState, `${dest}/hub`, { recursive: true, force: true, preserveTimestamps: true });
  const pruned = prune(cfg, today);
  say(
    `backup ${date}: ${copied} databases, ${snapshots} queues` +
      (failed.length ? `, ${failed.length} failed` : '') +
      (pruned.length ? `, removed ${pruned.join(', ')}` : ''),
  );
  if (failed.length) throw new Failed(`some databases could not be backed up:\n  ${failed.join('\n  ')}`);
  return { date, databases: copied, queues: snapshots, pruned };
}

export function prune(cfg: Cluster, today: Date = new Date()): string[] {
  const keep = cfg.backups.keep_days;
  const oldest = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (keep - 1));
  const gone: string[] = [];
  const folder = root(cfg);
  for (const name of isDir(folder) ? readdirSync(folder).sort() : []) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(name);
    if (!m) continue;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (Number.isNaN(d.getTime()) || d >= oldest) continue;
    rmSync(join(folder, name), { recursive: true, force: true });
    gone.push(name);
  }
  return gone;
}

function folderBytes(dir: string): number {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const st = statSync(join(dir, name));
    total += st.isDirectory() ? folderBytes(join(dir, name)) : st.size;
  }
  return total;
}

export function listing(cfg: Cluster): Backup[] {
  const folder = root(cfg);
  const rows: Backup[] = [];
  for (const name of isDir(folder) ? readdirSync(folder).sort() : []) {
    const dir = join(folder, name);
    const size = folderBytes(dir);
    const agents = isDir(`${dir}/agents`) ? readdirSync(`${dir}/agents`).sort() : [];
    rows.push({ date: name, bytes: size, agents });
    say(`  ${name}  ${(size / 2 ** 20).toFixed(1).padStart(8)} MiB  ${agents.join(', ')}`);
  }
  return rows;
}

// Put one agent's T3 databases (and its queue's snapshot, when the backup has one) back as they were on `day`; the
// agent is stopped while they are swapped.
export async function restore(
  cfg: Cluster,
  date: string,
  agentId: string,
  yes = false,
): Promise<{ restored: string[] }> {
  const src = `${root(cfg)}/${date}/agents/${agentId}`;
  if (!isDir(src)) throw new Failed(`no backup of ${agentId} on ${date} (agentctl backup list)`);
  const target = t3Root(cfg, agentId);
  const dbs = databases(src);
  const queueDump = `${root(cfg)}/${date}/queues/agent-${agentId}/dump.rdb`;
  const queueDir = `${config.agent(cfg, agentId).path}/home/${AGENT_QUEUE_DIR}`;
  const stack = `agentlab-agent-${agentId}`;
  const lines = [
    `stop ${stack}`,
    ...dbs.map((rel) => `REPLACE ${target}/${rel} with the ${date} copy (newer chats in it are lost)`),
    ...(exists(queueDump) ? [`REPLACE its queue with the ${date} snapshot (jobs since are run again or lost)`] : []),
    `start ${stack}`,
  ];
  for (const line of lines) say(`  ${line}`);
  if (!yes) throw new Needs("restoring overwrites the agent's current chats: re-run with --yes");
  needRoot('agentctl backup restore');
  const plan = new Plan(false);
  await deploy.stop(cfg, stack, plan);
  for (const rel of dbs) {
    const dst = join(target, rel);
    for (const sidecar of ['-wal', '-shm', '-journal']) {
      if (exists(dst + sidecar)) unlinkSync(dst + sidecar); // a stale WAL would be replayed onto the restored file
    }
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(join(src, rel), dst);
    chown(dst, AGENT_UID);
  }
  if (exists(queueDump)) {
    // the AOF goes aside, so the queue starts from the snapshot and writes a new AOF from it
    const aof = join(queueDir, 'appendonlydir');
    if (isDir(aof)) run(['mv', '--', aof, `${aof}.before-restore-${date}`]);
    mkdirSync(queueDir, { recursive: true });
    copyFileSync(queueDump, join(queueDir, 'dump.rdb'));
    chown(join(queueDir, 'dump.rdb'), AGENT_UID);
  }
  await deploy.start(cfg, stack, plan);
  return { restored: dbs };
}
