// Folders agentlab keeps inside the agents' pool, so the pool's one image caps them with everything else: the host
// agent's folder, the backups, the queues, the releases and Bun, the build cache and the Docker volumes
// (@agentlab/core/storage poolFolders). Each is a btrfs subvolume in <data>/agents/.agentlab, bound where it belongs at
// boot by agentlab-disks (a shell script: Bun and the releases are in the pool), right after the pool; a unit that uses
// one waits for it.
//
// A folder that already holds files moves in a job of its own (agentlab-pool-<name>, a transient unit outside the host
// agent's, since the apply that starts it may run in the host agent's own terminal): it waits for agentctl's lock, so
// for that apply and any backup or update, copies while things run, stops what writes in it for the last changes (its
// units, and for the queues the containers that mount them), checks the copy, sets the folder aside as
// <path>.before-pool (never deleted: a person removes it), binds the copy in its place and starts what it stopped
// again. Any failure leaves the folder where it was; the copy so far stays for the next try.
import { gb, caps, PART_OF, poolFolders, BUN_ROOT, RELEASES, type PoolFolderName } from '@agentlab/core/storage';
import * as measure from '@agentlab/platform/storage/measure';
import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import type { Cluster } from '../../../utils/config.ts';
import { event } from './convert.ts';
import * as disks from './disks.ts';
import type { Checks } from '../../stacks/index.ts';
import { hostagent } from '../../host-agent/index.ts';
import {
  CHECKOUT,
  differs,
  exists,
  Failed,
  isDir,
  isFile,
  isRoot,
  needRoot,
  Plan,
  run,
  say,
  self,
  sizeBytes,
  warn,
  which,
  writeAtomic,
} from '../../../utils/util.ts';
import { errorText } from '@agentlab/platform/utils/text';

export interface PoolFolder {
  name: PoolFolderName;
  path: string; // where it belongs ('' for one used only in the pool)
  sub: string; // its subvolume in the pool
  units: string[]; // the host's units that use it: they wait for it at boot
  stop: string[]; // those stopped for a move's last changes
  containers: boolean; // a move stops the running containers that mount it for its last changes, and starts them again
  keys: string[]; // paths in it that must come across byte for byte (a folder: each file in it)
}

// the units that run from a release on Bun (the queue runs the host's Valkey, outside them)
const RUN_FROM_RELEASE = ['agentlab-watch.service', 'agentlab-throttle.service'];
export const QUEUE_UNIT = 'agentlab-queue.service';

// everything: hard links, ACLs, extended attributes, sparse files, owners by number; nothing from another filesystem
export const COPY = ['rsync', '-aHAXS', '--numeric-ids', '--delete', '-x'];
const COPY_FOR_S = 6 * 3600;

// Seams the tests replace: what the host says, and where its releases and Bun are.
export const io = {
  bytes: (path: string): number => measure.du(path),
  poolFs: (pool: string): string => disks.mountFs(pool),
  mountsInside: (dir: string): string[] => {
    const [, out] = run(['findmnt', '-rn', '-o', 'TARGET'], { check: false });
    return out.split('\n').filter((m) => m.startsWith(`${dir}/`));
  },
  holders: (dir: string): string[] => disks.holders(dir),
  jobActive: (name: string): boolean => {
    const state = run(['systemctl', 'is-active', jobUnit(name)], { check: false })[1].trim();
    return state === 'active' || state === 'activating';
  },
  unitActive: (unit: string): boolean => run(['systemctl', 'is-active', '-q', unit], { check: false })[0] === 0,
  systemd: '/etc/systemd/system',
  roots: { releases: RELEASES, bun: BUN_ROOT },
};

export function folders(cfg: Cluster): PoolFolder[] {
  const ha = cfg.host_agent;
  const home = relative(hostagent.folder(cfg), ha.home);
  const signIns = [...Object.values(hostagent.SIGN_INS), hostagent.POOL_CONFIG, hostagent.T3_DB, '.ssh'];
  const uses: Partial<Record<PoolFolderName, Pick<PoolFolder, 'units' | 'stop' | 'containers'>>> = {
    'host-agent': { units: [hostagent.UNIT], stop: [hostagent.UNIT], containers: false },
    queues: { units: [QUEUE_UNIT], stop: [QUEUE_UNIT], containers: true },
    // only agentctl writes them, and the move holds its lock: the units reading them keep running
    releases: { units: RUN_FROM_RELEASE, stop: [], containers: false },
    bun: { units: RUN_FROM_RELEASE, stop: [], containers: false },
  };
  return poolFolders(cfg.data, ha.enabled ? hostagent.folder(cfg) : '', io.roots).map(([name, path, sub]) => ({
    name,
    path,
    sub,
    units: [],
    stop: [],
    containers: false,
    ...uses[name],
    keys: name === 'host-agent' ? signIns.map((rel) => `${home}/${rel}`) : [],
  }));
}

export function pool(cfg: Cluster): string {
  return `${cfg.data}/agents`;
}

export function beforePool(f: PoolFolder): string {
  return `${f.path}.before-pool`;
}

export function jobUnit(name: string): string {
  return `agentlab-pool-${name}`;
}

// Why nothing can live in the pool here, or '': it must be a shared pool image, mounted, and btrfs.
export function notInPool(cfg: Cluster): string {
  const st = cfg.storage;
  if (st.mode !== 'shared' || !st.pool_size)
    return "the agents' storage is not a shared pool image ([storage] pool_size)";
  if (!disks.io.isMount(pool(cfg))) return `the pool is not mounted at ${pool(cfg)}`;
  const fs = io.poolFs(pool(cfg));
  return fs === 'btrfs' ? '' : `the pool is ${fs || 'of no known filesystem'}, not btrfs`;
}

function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function hasFiles(dir: string): boolean {
  return isDir(dir) && readdirSync(dir).length > 0;
}

// Why `f` (`bytes` on disk) can't move into the pool now, or ''.
export function refused(cfg: Cluster, f: PoolFolder, bytes: number): string {
  if (lexists(beforePool(f))) return `${beforePool(f)} is left from an earlier move: look in it and remove it first`;
  const tools = ['btrfs', 'rsync', 'findmnt'].filter((t) => !which(t));
  if (tools.length) return `${tools.join(', ')} not installed (btrfs-progs, rsync, util-linux)`;
  const inside = io.mountsInside(f.path);
  if (inside.length) return `${inside.join(', ')} mounted inside it would stay behind: unmount them first`;
  const held = f.containers ? [] : io.holders(f.path);
  if (held.length) return `running containers use it (${held.join(', ')}): stop them first`;
  const need = Math.ceil(bytes * disks.HEADROOM);
  const free = disks.io.usage(pool(cfg))?.avail ?? 0;
  if (need > free)
    return `the pool has ${gb(free)} free and the copy needs ${gb(need)}: free some of the pool, or raise [storage] budget`;
  return '';
}

// `agentctl storage into-pool <name>`: the move, run as jobUnit(name) (moveJob).
export async function job(cfg: Cluster, name: string): Promise<void> {
  needRoot(`agentctl storage into-pool ${name}`);
  const movable = folders(cfg).filter((x) => x.path);
  const f = movable.find((x) => x.name === name);
  if (!f) throw new Failed(`no folder ${name} to move into the pool (${movable.map((x) => x.name).join(', ')})`);
  const off = notInPool(cfg);
  if (off) throw new Failed(`${f.path} stays outside the agents' pool: ${off}`);
  if (exists(f.sub) || !hasFiles(f.path)) {
    say(`nothing to move: ${exists(f.sub) ? `${f.path} is in the pool (${f.sub})` : `${f.path} is empty`}`);
    return;
  }
  const bytes = io.bytes(f.path);
  const why = refused(cfg, f, bytes);
  if (why) {
    await event(cfg, `${f.path} stays outside the agents' pool`, why, false);
    throw new Failed(`${f.path} stays outside the agents' pool: ${why}`);
  }
  const staged = `${f.sub}.new`; // the copy, until it checks out
  say(`moving ${f.path} (${gb(bytes)}) into the agents' pool`);
  const stopped: string[] = [];
  let containers: string[] = [];
  try {
    if (!exists(staged)) {
      mkdirSync(dirname(staged), { recursive: true, mode: 0o700 });
      run(['btrfs', 'subvolume', 'create', staged]);
    }
    nocow(f, staged);
    // the bulk while it runs, so what writes in it is stopped only for what changed since
    run([...COPY, `${f.path}/`, `${staged}/`], { check: false, timeout: COPY_FOR_S });
    for (const unit of f.stop.filter((u) => io.unitActive(u))) {
      say(`stopping ${unit} for the last changes`);
      run(['systemctl', 'stop', unit]);
      stopped.push(unit);
    }
    if (f.containers) {
      containers = io.holders(f.path);
      if (containers.length) {
        say(`stopping the containers that use it for the last changes (${containers.join(', ')})`);
        run(['docker', 'stop', ...containers]);
      }
    }
    run([...COPY, `${f.path}/`, `${staged}/`], { timeout: COPY_FOR_S });
    const mismatch = copyDiffers(f, f.path, staged);
    if (mismatch) throw new Failed(`the copy does not match the folder: ${mismatch}`);
    swap(f, staged);
    await dropIns(f, new Plan(false));
    say(`${f.path} is in the agents' pool; the folder from before is ${beforePool(f)}`);
    await event(
      cfg,
      `${f.path} moved into the agents' pool`,
      `${gb(bytes)}; ${beforePool(f)} is kept until you remove it`,
    );
  } catch (error) {
    const said = errorText(error);
    await event(
      cfg,
      `${f.path} could not move into the agents' pool`,
      `${said.slice(-300)}; it stays where it was`,
      false,
    );
    throw error;
  } finally {
    // the containers find their folder at the same path, now in the pool; the host agent restarts even when nothing
    // stopped it: the apply that started this left that to it
    if (containers.length) {
      const [rc, out] = run(['docker', 'start', ...containers], { check: false });
      if (rc) warn(`the containers did not start again: ${out.slice(-300)}; run docker start ${containers.join(' ')}`);
    }
    const again = f.name === 'host-agent' && !stopped.length ? [hostagent.UNIT] : stopped;
    for (const unit of again) {
      const [rc, out] = run(['systemctl', stopped.includes(unit) ? 'start' : 'restart', unit], { check: false });
      if (rc) warn(`${unit} did not start again: ${out.slice(-300)}; run systemctl start ${unit}`);
    }
  }
}

// The job's transient unit: in the agents' pool slice, its page cache capped, outside the host agent's unit.
export function moveJob(configPath: string, name: string): string[] {
  return [
    'systemd-run',
    '--unit',
    jobUnit(name),
    '--collect',
    '--quiet',
    '-p',
    'Slice=agentlab.slice',
    '-p',
    'MemoryHigh=2G',
    '-p',
    'MemoryMax=3G',
    '-p',
    'MemorySwapMax=0',
    '-p',
    'Nice=10',
    `--setenv=AGENTLAB_CHECKOUT=${CHECKOUT}`,
    ...self(),
    '--config',
    resolve(configPath),
    'storage',
    'into-pool',
    name,
  ];
}

// What agentlab-disks mounts at boot, one per line: "image <file> <mount point>" for each storage image, then
// "bind <subvolume> <path>" for each folder kept in the pool (bound once it is there).
export function mountsPath(cfg: Cluster): string {
  return `${cfg.data}/rendered/mounts`;
}

export function mountsList(cfg: Cluster): string {
  const lines = disks.units(cfg).map((u) => `image\t${u.image}\t${u.mount}`);
  if (cfg.storage.mode === 'shared' && cfg.storage.pool_size)
    for (const f of folders(cfg).filter((x) => x.path)) lines.push(`bind\t${f.sub}\t${f.path}`);
  return lines.map((l) => `${l}\n`).join('');
}

export async function writeMounts(cfg: Cluster, plan: Plan): Promise<void> {
  const path = mountsPath(cfg);
  const text = mountsList(cfg);
  if (!differs(path, text)) return;
  await plan.do(`write ${path} (what agentlab-disks mounts at boot)`, null, () => {
    mkdirSync(dirname(path), { recursive: true });
    writeAtomic(path, text);
  });
}

// On apply: each folder in the pool and bound in place; a new one made there, one that holds files handed to its job.
// The names whose job will move them once this agentctl is done.
export async function ensure(cfg: Cluster, plan: Plan, configPath: string): Promise<Set<PoolFolderName>> {
  const moving = new Set<PoolFolderName>();
  if (notInPool(cfg)) return moving; // doctor says why
  for (const f of folders(cfg)) {
    if (exists(f.sub) || !f.path || !hasFiles(f.path)) {
      if (!exists(f.sub))
        await plan.do(
          f.path
            ? `make ${f.path} a folder in the agents' pool (${f.sub})`
            : `make the ${f.name} folder in the agents' pool (${f.sub})`,
          null,
          () => {
            mkdirSync(dirname(f.sub), { recursive: true, mode: 0o700 });
            run(['btrfs', 'subvolume', 'create', f.sub]);
            if (f.path) bind(f);
          },
        );
      else if (f.path && !disks.io.isMount(f.path)) {
        if (hasFiles(f.path)) {
          warn(
            `${f.path} holds files but is not bound to its folder in the pool (${f.sub}): move them aside, then apply`,
          );
          continue;
        }
        await plan.do(`bind ${f.sub} at ${f.path}`, null, () => {
          bind(f);
        });
      }
      await dropIns(f, plan);
      continue;
    }
    if (io.jobActive(f.name)) {
      say(`  ${f.path} is moving into the agents' pool (journalctl -u ${jobUnit(f.name)})`);
      moving.add(f.name);
      continue;
    }
    const bytes = io.bytes(f.path);
    const why = refused(cfg, f, bytes);
    if (why) {
      warn(`${f.path} stays outside the agents' pool: ${why}`);
      continue;
    }
    const cmd = moveJob(configPath, f.name);
    const stopping = [...f.stop, ...(f.containers ? ['the containers that use it'] : [])];
    const stops = stopping.length ? `, stops ${stopping.join(' and ')} for the last changes` : '';
    const got = await plan.do(
      `move ${f.path} (${gb(bytes)}) into the agents' pool once this agentctl is done: ${jobUnit(f.name)} copies it` +
        `${stops}, checks the copy and binds it in place; the folder stays as ${beforePool(f)} ` +
        `(journalctl -u ${jobUnit(f.name)})`,
      null,
      () => {
        const [rc, out] = run(cmd, { check: false });
        if (rc) warn(`${f.path} did not start moving into the pool: ${out.slice(-300)}`);
        return rc === 0;
      },
    );
    if (plan.dry) say(`      ${cmd.join(' ')}`);
    if (plan.dry || got === true) moving.add(f.name);
  }
  return moving;
}

function bind(f: PoolFolder): void {
  mkdirSync(f.path, { recursive: true, mode: 0o700 });
  run(['mount', '--bind', f.sub, f.path]);
}

export function dropInPath(unit: string, f: PoolFolder): string {
  return `${io.systemd}/${unit}.d/20-pool-${f.name}.conf`;
}

// A unit that uses the folder never starts on the empty folder under the bind: it waits for agentlab-disks at boot.
export function dropInText(f: PoolFolder): string {
  return (
    "# agentlab: a folder it uses lives in the agents' pool, bound at boot by agentlab-disks; written by agentctl apply.\n" +
    '[Unit]\n' +
    'After=agentlab-disks.service\n' +
    `RequiresMountsFor=${f.path}\n` +
    '\n' +
    '[Service]\n' +
    `ExecStartPre=/usr/bin/mountpoint -q ${f.path}\n`
  );
}

// Once the folder is in the pool and bound, each unit that uses it waits for it.
async function dropIns(f: PoolFolder, plan: Plan): Promise<void> {
  if (!f.path || !exists(f.sub)) return;
  for (const unit of f.units) {
    const legacy = `${io.systemd}/${unit}.d/20-pool-folder.conf`; // the host agent's, from before each folder had its own
    if (exists(legacy))
      await plan.do(`remove ${legacy}`, null, () => {
        rmSync(legacy);
      });
    const path = dropInPath(unit, f);
    if (!differs(path, dropInText(f))) continue;
    await plan.do(`write ${path} (${unit} waits for ${f.path} at boot)`, null, () => {
      writeAtomic(path, dropInText(f));
      run(['systemctl', 'daemon-reload']);
    });
  }
}

// Busy databases (T3's) uncompressed and written in place in the copy, as in an agent's folder.
function nocow(f: PoolFolder, staged: string): void {
  for (const rel of disks.NOCOW.filter((r) => isDir(`${f.path}/${r}`))) {
    mkdirSync(`${staged}/${rel}`, { recursive: true, mode: 0o700 });
    run(['chattr', '+C', `${staged}/${rel}`], { check: false });
  }
}

// Entries (all kinds) and bytes (regular files') below `dir`, on its filesystem.
function tally(dir: string): { entries: number; bytes: number } {
  const [, out] = run(['find', dir, '-xdev', '-printf', '%y %s\\n'], { check: false, timeout: COPY_FOR_S });
  const lines = out.split('\n').filter(Boolean);
  const bytes = lines.filter((l) => l.startsWith('f ')).reduce((n, l) => n + Number(l.slice(2)), 0);
  return { entries: lines.length, bytes };
}

// f's key files under `root`, relative to it.
export function keyFiles(f: PoolFolder, root: string): string[] {
  return f.keys.flatMap((rel) => {
    if (isDir(`${root}/${rel}`)) return readdirSync(`${root}/${rel}`).map((n) => `${rel}/${n}`);
    return isFile(`${root}/${rel}`) ? [rel] : [];
  });
}

// Why the copy at `to` is not the folder at `from`, or '': rsync finds nothing left to change (contents, owners,
// modes, links, xattrs), the entries and bytes add up, and every key file is the same byte for byte.
export function copyDiffers(f: PoolFolder, from: string, to: string): string {
  const [rc, out] = run([...COPY, '--dry-run', '--itemize-changes', `${from}/`, `${to}/`], {
    check: false,
    timeout: COPY_FOR_S,
  });
  if (rc) return `rsync could not compare them (exit ${rc}): ${out.slice(-300)}`;
  if (out.trim()) return `rsync still finds changes: ${out.trim().split('\n').slice(0, 3).join('; ')}`;
  const [a, b] = [tally(from), tally(to)];
  if (a.entries !== b.entries || a.bytes !== b.bytes)
    return `${a.entries} entries of ${a.bytes} bytes in the folder, ${b.entries} of ${b.bytes} in the copy`;
  const changed = keyFiles(f, from).filter(
    (rel) => run(['cmp', '-s', `${from}/${rel}`, `${to}/${rel}`], { check: false })[0] !== 0,
  );
  return changed.length ? `${changed.join(', ')} differ` : '';
}

// The folder set aside and the copy bound in its place, each step undone should a later one fail.
function swap(f: PoolFolder, staged: string): void {
  const undo: string[][] = [];
  try {
    run(['mv', '-T', f.path, beforePool(f)]);
    undo.unshift(['mv', '-T', beforePool(f), f.path]);
    run(['mv', '-T', staged, f.sub]);
    undo.unshift(['mv', '-T', f.sub, staged]);
    mkdirSync(f.path, { mode: 0o700 });
    undo.unshift(['rmdir', f.path]);
    run(['mount', '--bind', f.sub, f.path]);
  } catch (error) {
    for (const cmd of undo) run(cmd, { check: false });
    throw error;
  }
}

// Doctor: each folder in the pool and bound, its size against its share of the pool (a soft cap: a warning past it),
// and what a move left behind.
export function checks(cfg: Cluster, c: Checks): void {
  const off = notInPool(cfg);
  if (off) {
    c.add('pool-folders', false, `agentlab's folders stay outside the agents' pool: ${off}`, '', 'info');
    return;
  }
  if (!isRoot()) {
    c.sudo('pool-folders', "the folders kept in the agents' pool (the host agent's is root's)");
    return;
  }
  const cap = caps(sizeBytes(cfg.storage.budget));
  for (const f of folders(cfg)) {
    const id = `pool-${f.name}`;
    const where = f.path || f.sub;
    const bytes = io.bytes(where);
    const share = cap[PART_OF[f.name]];
    if (!exists(f.sub)) {
      c.add(
        id,
        false,
        `${where} (${gb(bytes)}) is not in the agents' pool yet, so the pool's cap does not hold it`,
        'agentctl apply --dry-run says what moving it takes, then agentctl apply',
        'warning',
      );
    } else if (f.path && !disks.io.isMount(f.path)) {
      c.add(
        id,
        false,
        `${f.path} is not bound to its folder in the pool (${f.sub})` +
          (f.units.length ? `, so ${f.units.join(', ')} do not start` : ''),
        'agentctl apply (it binds it); then journalctl -u agentlab-disks',
      );
    } else {
      const within = bytes <= share;
      c.add(
        id,
        within,
        `${where}: ${gb(bytes)} in the agents' pool, ${within ? 'within' : 'past'} its ${gb(share)} share of it`,
        'free some of it, or raise [storage] budget',
        'warning',
      );
    }
    if (f.path && lexists(beforePool(f)))
      c.add(
        `${id}-before`,
        false,
        `${beforePool(f)} (${gb(io.bytes(beforePool(f)))}) is ${f.path} from before the pool, kept for you`,
        `once it works from the pool, and with the owner's OK: sudo rm -rf ${beforePool(f)}`,
        'warning',
      );
  }
}
