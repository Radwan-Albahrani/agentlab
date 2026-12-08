// Nightly backups (the host's `backup` job runs `agentctl backup run`): agents' T3 and companion databases, the
// WhatsApp sessions, Docket's database, every stack's queue (a snapshot of each), hub state, the secrets, state and
// bark folders (owner-only, 0600) and the config. Sets are
// kept [backups] keep_days, and fewer when they would pass their cap in the disk budget.
import { sizeBytes } from '@agentlab/platform/cluster';
import { SERVICE_QUEUE_USER } from '@agentlab/core/channels';
import { MAX_DEPTH, SafeFolder } from '@agentlab/platform/files/safe';
import { caps, gb } from '@agentlab/core/storage';
import { du } from '@agentlab/platform/storage/measure';
import { chmodSync, copyFileSync, cpSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import * as channels from './channels.ts';
import * as config from './config.ts';
import type { Cluster } from './config.ts';
import * as deploy from './deploy.ts';
import * as queues from './queues.ts';
import * as render from './render.ts';
import {
  AGENT_UID,
  errorText,
  exists,
  Failed,
  isDir,
  Needs,
  needRoot,
  Plan,
  readText,
  run,
  say,
  TimeoutExpired,
  warn,
} from './util.ts';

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

// Every database file under `sub` below `base` (paths relative to `sub`), skipping caches and empty files. The walk
// goes through open folders and skips links: an agent's link never makes root back up a file outside its folder.
export function databases(base: string, sub = ''): string[] {
  const out: string[] = [];
  const walk = (folder: SafeFolder, rel: string, depth: number): void => {
    for (const e of folder.entries()) {
      if (e.dir) {
        if (depth <= 1 || ['node_modules', '.git', 'cache', 'Cache'].includes(e.name)) continue;
        let child: SafeFolder;
        try {
          child = folder.folder(e.name);
        } catch {
          continue; // gone, or a link by now
        }
        try {
          walk(child, join(rel, e.name), depth - 1);
        } finally {
          child.close();
        }
        continue;
      }
      const st = folder.lstat(e.name);
      if (st?.isFile() && DB_SUFFIXES.some((x) => e.name.endsWith(x)) && st.size > 0) {
        // an empty file holds no data; T3's server-owner.sqlite is one, write-locked while t3 serve runs
        out.push(join(rel, e.name));
      }
    }
  };
  let top: SafeFolder;
  try {
    top = new SafeFolder(base, sub);
  } catch {
    return [];
  }
  try {
    walk(top, '', MAX_DEPTH);
  } finally {
    top.close();
  }
  return out.sort();
}

export const T3_DIR = 'home/.t3'; // in the agent's folder

export function t3Root(cfg: Cluster, agentId: string): string {
  return `${config.agent(cfg, agentId).path}/${T3_DIR}`;
}

function parent(rel: string): string {
  const up = dirname(rel);
  return up === '.' ? '' : up;
}

const VACUUM = join(import.meta.dir, 'db', 'vacuum.ts');
export const HANG_S = 30; // on top of busyS: a copy still running then is stuck (a FIFO swapped in) and is killed

// A consistent copy of the database `rel` below `base` at `dst`, or an error saying why not; reached through open
// folders, never a link or a file it leads to (db/vacuum.ts), in a child process killed when it hangs.
export function copyDb(base: string, rel: string, dst: string, busyS: number = BUSY_S): void {
  mkdirSync(dirname(dst), { recursive: true });
  const tmp = `${dst}.tmp`;
  rmSync(tmp, { force: true });
  let rc: number;
  let out: string;
  try {
    [rc, out] = run([process.execPath, VACUUM, base, rel, tmp, String(busyS)], {
      check: false,
      timeout: busyS + HANG_S,
    });
  } catch (error) {
    rmSync(tmp, { force: true });
    if (error instanceof TimeoutExpired) throw new Failed(`its copy hung (stopped after ${busyS + HANG_S} s)`);
    throw error;
  }
  if (rc) {
    rmSync(tmp, { force: true });
    if (/locked|busy/i.test(out)) throw new Failed(`database is locked (gave up after ${busyS} s)`);
    throw new Failed(out.split('\n').findLast(Boolean) ?? `its copy failed (${rc})`);
  }
  run(['mv', '-f', '--', tmp, dst]);
}

// One database of a backup (`src`) put back as `rel` in the agent's T3 folder, its stale sidecars removed; never
// through a link the agent planted, and owned by the agent from the start.
export function putBack(agentPath: string, rel: string, src: string): void {
  using folder = new SafeFolder(agentPath, join(T3_DIR, parent(rel)), { create: true });
  const name = basename(rel);
  for (const sidecar of ['-wal', '-shm', '-journal']) folder.remove(name + sidecar); // a stale WAL would be replayed
  folder.copyFrom(name, src, { uid: AGENT_UID });
}

// A queue snapshot (`dump`) put back in the agent's queue folder, its AOF moved aside so the queue starts from the
// snapshot; never through a link the agent planted.
export function putBackQueue(agentPath: string, dump: string, date: string): void {
  using folder = new SafeFolder(agentPath, `home/${AGENT_QUEUE_DIR}`, { create: true });
  if (folder.lstat('appendonlydir')?.isDirectory()) {
    const aside = `appendonlydir.before-restore-${date}`;
    folder.rename('appendonlydir', folder.lstat(aside) ? `${aside}-${Date.now()}` : aside);
  }
  folder.copyFrom('dump.rdb', dump, { uid: AGENT_UID });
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

// Who a queue's snapshot runs as: on a person's channels queue the service's user (its default user may only ping),
// elsewhere the default user.
export function queueAuth(cfg: Cluster, name: string): queues.Auth | undefined {
  const who = channels.people(cfg).find((p) => channels.queueName(p) === name);
  if (who === undefined) return undefined;
  const password = (readText(channels.queueKey(cfg, who, SERVICE_QUEUE_USER)) ?? '').trim();
  if (!password) throw new Failed(`the password of its ${SERVICE_QUEUE_USER} user is missing`);
  return { user: SERVICE_QUEUE_USER, password };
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
  await queues.snapshot(socket, queueAuth(cfg, name));
}

export const PRIVATE_FOLDERS = ['secrets', 'state', 'bark']; // under the data folder; copied into every set, owner only

// A folder copied with folders 0700 and files 0600; links are skipped, so nothing outside it is ever read.
export function copyPrivate(src: string, dst: string): number {
  mkdirSync(dst, { recursive: true, mode: 0o700 });
  chmodSync(dst, 0o700);
  let files = 0;
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if (e.isDirectory()) files += copyPrivate(join(src, e.name), join(dst, e.name));
    else if (e.isFile()) {
      copyFileSync(join(src, e.name), join(dst, e.name));
      chmodSync(join(dst, e.name), 0o600);
      files++;
    }
  }
  return files;
}

export async function runBackup(cfg: Cluster, configPath: string, today: Date = new Date()): Promise<Done> {
  needRoot('agentctl backup run');
  const date = day(today);
  const dest = `${root(cfg)}/${date}`;
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  let copied = 0;
  const failed: string[] = [];
  // [name, base, folder below it]: an agent's folders are walked from its own, part by part
  const sources: [string, string, string][] = [
    ...cfg.agents.map((a): [string, string, string] => [`agents/${a.id}`, a.path, T3_DIR]),
    ...cfg.companions.map((c): [string, string, string] => [
      `companions/${c.name}`,
      `${cfg.data}/companions/${c.name}`,
      '',
    ]),
    // a WhatsApp channel's session: a restore keeps the phone linked
    ...cfg.channels
      .filter((c) => c.app === 'whatsapp')
      .map((c): [string, string, string] => [`whatsapp/${c.id}`, channels.sessionOf(cfg, c.owner, c.id), '']),
    ['docket', `${cfg.data}/docket`, ''],
  ];
  for (const [name, base, sub] of sources) {
    for (const rel of databases(base, sub)) {
      try {
        copyDb(base, join(sub, rel), join(dest, name, rel));
        copied++;
      } catch (error) {
        failed.push(`${name}/${rel}: ${errorText(error)}`);
      }
    }
  }
  let snapshots = 0;
  const queueList: [string, string, string, string][] = [
    ...queueSources(cfg).map(([name, socket, dir]): [string, string, string, string] => [name, socket, dir, '']),
    ...cfg.agents.map((a): [string, string, string, string] => [
      `agent-${a.id}`,
      '',
      a.path,
      `home/${AGENT_QUEUE_DIR}`,
    ]),
  ];
  for (const [name, socket, base, sub] of queueList) {
    let folder: SafeFolder;
    try {
      folder = new SafeFolder(base, sub);
    } catch {
      continue;
    }
    try {
      if (socket && !exists(socket)) continue;
      await snapshotQueue(cfg, name, socket);
      const target = join(dest, 'queues', name, 'dump.rdb');
      mkdirSync(dirname(target), { recursive: true });
      if (!folder.copyTo('dump.rdb', target)) throw new Failed('its dump.rdb is missing or not a plain file');
      snapshots++;
    } catch (error) {
      failed.push(`queues/${name}: ${errorText(error)}`);
    } finally {
      folder.close();
    }
  }
  copyFileSync(configPath, `${dest}/cluster.toml`);
  const hubState = `${cfg.data}/hub/data`;
  if (isDir(hubState)) cpSync(hubState, `${dest}/hub`, { recursive: true, force: true, preserveTimestamps: true });
  for (const name of PRIVATE_FOLDERS) {
    if (isDir(`${cfg.data}/${name}`)) copyPrivate(`${cfg.data}/${name}`, `${dest}/${name}`);
  }
  const pruned = prune(cfg, today);
  const capped = capBackups(cfg);
  const removed = [
    ...pruned.map((d) => `${d} (older than ${cfg.backups.keep_days} days)`),
    ...capped.gone.map(([d, bytes]) => `${d} (${gb(bytes)}, to keep backups under their ${gb(capped.cap)} cap)`),
  ];
  say(
    `backup ${date}: ${copied} databases, ${snapshots} queues` +
      (failed.length ? `, ${failed.length} failed` : '') +
      (removed.length ? `, removed ${removed.join(', ')}` : ''),
  );
  const tooBig = newestTooBig(capped);
  if (tooBig) warn(tooBig);
  if (failed.length) throw new Failed(`some databases could not be backed up:\n  ${failed.join('\n  ')}`);
  return { date, databases: copied, queues: snapshots, pruned: [...pruned, ...capped.gone.map(([d]) => d)] };
}

const SET = /^\d{4}-\d{2}-\d{2}$/; // one night's backup set

export interface Capped {
  gone: [string, number][]; // [date, bytes] removed, oldest first
  newest: number; // bytes of the newest set, which always stays
  cap: number;
}

export function backupsCap(cfg: Cluster): number {
  return caps(sizeBytes(cfg.storage.budget)).backups;
}

// [date, bytes on disk] of every set, oldest first.
export function setSizes(cfg: Cluster): [string, number][] {
  const folder = root(cfg);
  return (isDir(folder) ? readdirSync(folder) : [])
    .filter((n) => SET.test(n))
    .sort()
    .map((n) => [n, du(join(folder, n))]);
}

// The backups folder kept under its cap (its share of [storage] budget): the oldest sets go first until the whole
// folder fits (anything else in it counts, but only sets are removed), and the newest always stays.
export function capBackups(cfg: Cluster, cap: number = backupsCap(cfg)): Capped {
  const folder = root(cfg);
  const sets = setSizes(cfg);
  let total = du(folder);
  const gone: [string, number][] = [];
  while (total > cap && sets.length > 1) {
    const [date, bytes] = sets.shift() as [string, number];
    rmSync(join(folder, date), { recursive: true, force: true });
    gone.push([date, bytes]);
    total -= bytes;
  }
  return { gone, newest: sets.at(-1)?.[1] ?? 0, cap };
}

// The warning when the newest set alone is past the cap, or ''.
export function newestTooBig(c: Pick<Capped, 'newest' | 'cap'>): string {
  if (c.newest <= c.cap) return '';
  return `the newest backup alone takes ${gb(c.newest)}, past the backups cap of ${gb(c.cap)}: raise [storage] budget`;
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
  const agentPath = config.agent(cfg, agentId).path;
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
  for (const rel of dbs) putBack(agentPath, rel, join(src, rel));
  if (exists(queueDump)) putBackQueue(agentPath, queueDump, date);
  await deploy.start(cfg, stack, plan);
  return { restored: dbs };
}
