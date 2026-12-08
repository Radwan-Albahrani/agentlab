// Folders agentlab keeps inside the agents' pool, so the pool's one image caps them with everything else: the host
// agent's folder and the backups (@agentlab/core/storage poolFolders). Each is a btrfs subvolume in <data>/agents/.agentlab,
// bound where it belongs at boot (agentlab-disks, right after the pool); a unit that uses one waits for it.
//
// A folder that already holds files moves in a job of its own (agentlab-pool-<name>, a transient unit outside the host
// agent's, since the apply that starts it may run in the host agent's own terminal): it waits for agentctl's lock, so
// for that apply and any backup run, copies while things run, stops the folder's unit for the last changes, checks the
// copy, sets the folder aside as <path>.before-pool (never deleted: a person removes it), binds the copy in its place
// and starts the unit again. Any failure leaves the folder where it was; the copy so far stays for the next try.
import { gb, caps, poolFolders, type PoolFolderName } from '@agentlab/core/storage';
import * as measure from '@agentlab/platform/storage/measure';
import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import type { Cluster } from './config.ts';
import { event } from './convert.ts';
import * as disks from './disks.ts';
import type { Checks } from './health.ts';
import * as hostagent from './hostagent.ts';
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
} from './util.ts';

export interface PoolFolder {
  name: PoolFolderName;
  path: string; // where it belongs
  sub: string; // its subvolume in the pool
  unit: string; // the unit that writes in it, stopped for the last changes ('' for none)
  keys: string[]; // paths in it that must come across byte for byte (a folder: each file in it)
}

// everything: hard links, ACLs, extended attributes, sparse files, owners by number; nothing from another filesystem
export const COPY = ['rsync', '-aHAXS', '--numeric-ids', '--delete', '-x'];
const COPY_FOR_S = 6 * 3600;

// Seams the tests replace: what the host says.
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
};

export function folders(cfg: Cluster): PoolFolder[] {
  const ha = cfg.host_agent;
  const home = relative(hostagent.folder(cfg), ha.home);
  const signIns = [...Object.values(hostagent.SIGN_INS), hostagent.POOL_CONFIG, hostagent.T3_DB, '.ssh'];
  return poolFolders(cfg.data, ha.enabled ? hostagent.folder(cfg) : '').map(([name, path, sub]) => ({
    name,
    path,
    sub,
    unit: name === 'host-agent' ? hostagent.UNIT : '',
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
  const held = io.holders(f.path);
  if (held.length) return `running containers use it (${held.join(', ')}): stop them first`;
  const need = Math.ceil(bytes * disks.HEADROOM);
  const free = disks.io.usage(pool(cfg))?.avail ?? 0;
  if (need > free)
    return `the pool has ${gb(free)} free and the copy needs ${gb(need)}: free some of the pool, or grow it ([storage] pool_size)`;
  return '';
}

// `agentctl storage into-pool <name>`: the move, run as jobUnit(name) (moveJob).
export async function job(cfg: Cluster, name: string): Promise<void> {
  needRoot(`agentctl storage into-pool ${name}`);
  const f = folders(cfg).find((x) => x.name === name);
  if (!f)
    throw new Failed(
      `no folder ${name} to move into the pool (${folders(cfg)
        .map((x) => x.name)
        .join(', ')})`,
    );
  const off = notInPool(cfg);
  if (off) throw new Failed(`${f.path} stays outside the agents' pool: ${off}`);
  if (exists(f.sub) || !hasFiles(f.path)) {
    say(`nothing to move: ${exists(f.sub) ? `${f.path} is in the pool (${f.sub})` : `${f.path} is empty`}`);
    return;
  }
  const bytes = io.bytes(f.path);
  const why = refused(cfg, f, bytes);
  if (why) {
    event(cfg, `${f.path} stays outside the agents' pool`, why, false);
    throw new Failed(`${f.path} stays outside the agents' pool: ${why}`);
  }
  const staged = `${f.sub}.new`; // the copy, until it checks out
  say(`moving ${f.path} (${gb(bytes)}) into the agents' pool`);
  let stopped = false;
  try {
    if (!exists(staged)) {
      mkdirSync(dirname(staged), { recursive: true, mode: 0o700 });
      run(['btrfs', 'subvolume', 'create', staged]);
    }
    nocow(f, staged);
    // the bulk while it runs, so its unit is stopped only for what changed since
    run([...COPY, `${f.path}/`, `${staged}/`], { check: false, timeout: COPY_FOR_S });
    if (f.unit && io.unitActive(f.unit)) {
      say(`stopping ${f.unit} for the last changes`);
      run(['systemctl', 'stop', f.unit]);
      stopped = true;
    }
    run([...COPY, `${f.path}/`, `${staged}/`], { timeout: COPY_FOR_S });
    const mismatch = copyDiffers(f, f.path, staged);
    if (mismatch) throw new Failed(`the copy does not match the folder: ${mismatch}`);
    swap(f, staged);
    await dropIn(f, new Plan(false));
    say(`${f.path} is in the agents' pool; the folder from before is ${beforePool(f)}`);
    event(cfg, `${f.path} moved into the agents' pool`, `${gb(bytes)}; ${beforePool(f)} is kept until you remove it`);
  } catch (error) {
    const said = error instanceof Error ? error.message : String(error);
    event(cfg, `${f.path} could not move into the agents' pool`, `${said.slice(-300)}; it stays where it was`, false);
    throw error;
  } finally {
    // a restart even when nothing stopped it: the apply that started this left that to it
    if (f.unit) {
      const [rc, out] = run(['systemctl', stopped ? 'start' : 'restart', f.unit], { check: false });
      if (rc) warn(`${f.unit} did not start again: ${out.slice(-300)}; run systemctl start ${f.unit}`);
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

// On apply: each folder in the pool and bound in place; a new one made there, one that holds files handed to its job.
// The names whose job will stop and start their unit once this agentctl is done.
export async function ensure(cfg: Cluster, plan: Plan, configPath: string): Promise<Set<PoolFolderName>> {
  const moving = new Set<PoolFolderName>();
  if (notInPool(cfg)) return moving; // doctor says why
  for (const f of folders(cfg)) {
    if (exists(f.sub) || !hasFiles(f.path)) {
      if (!exists(f.sub))
        await plan.do(`make ${f.path} a folder in the agents' pool (${f.sub})`, null, () => {
          mkdirSync(dirname(f.sub), { recursive: true, mode: 0o700 });
          run(['btrfs', 'subvolume', 'create', f.sub]);
          bind(f);
        });
      else if (!disks.io.isMount(f.path)) {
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
      await dropIn(f, plan);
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
    const stops = f.unit ? `, stops ${f.unit} for the last changes` : '';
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

export function dropInPath(unit: string): string {
  return `${io.systemd}/${unit}.d/20-pool-folder.conf`;
}

// Its unit never starts on the empty folder under the bind: it waits for agentlab-disks to bind it at boot.
export function dropInText(f: PoolFolder): string {
  return (
    "# agentlab: its folder lives in the agents' pool, bound at boot by agentlab-disks; written by agentctl apply.\n" +
    '[Unit]\n' +
    'After=agentlab-disks.service\n' +
    `RequiresMountsFor=${f.path}\n` +
    '\n' +
    '[Service]\n' +
    `ExecStartPre=/usr/bin/mountpoint -q ${f.path}\n`
  );
}

async function dropIn(f: PoolFolder, plan: Plan): Promise<void> {
  const path = dropInPath(f.unit);
  if (!f.unit || !differs(path, dropInText(f))) return;
  await plan.do(`write ${path} (${f.unit} waits for ${f.path} at boot)`, null, () => {
    writeAtomic(path, dropInText(f));
    run(['systemctl', 'daemon-reload']);
  });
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

// Doctor: each folder in the pool and bound, its size against its share of the budget (a soft cap: a warning past it),
// and what a move left behind.
export function checks(cfg: Cluster, c: Checks): void {
  const off = notInPool(cfg);
  if (off) {
    c.add(
      'pool-folders',
      false,
      `the host agent's folder and the backups stay outside the agents' pool: ${off}`,
      '',
      'info',
    );
    return;
  }
  if (!isRoot()) {
    c.sudo('pool-folders', "the folders kept in the agents' pool (the host agent's is root's)");
    return;
  }
  const cap = caps(sizeBytes(cfg.storage.budget));
  for (const f of folders(cfg)) {
    const id = `pool-${f.name}`;
    const bytes = io.bytes(f.path);
    if (!exists(f.sub)) {
      c.add(
        id,
        false,
        `${f.path} (${gb(bytes)}) is not in the agents' pool yet, so the pool's cap does not hold it`,
        'agentctl apply --dry-run says what moving it takes, then agentctl apply',
        'warning',
      );
    } else if (!disks.io.isMount(f.path)) {
      c.add(
        id,
        false,
        `${f.path} is not bound to its folder in the pool (${f.sub})${f.unit ? `, so ${f.unit} does not start` : ''}`,
        'agentctl apply (it binds it); then journalctl -u agentlab-disks',
      );
    } else {
      const within = bytes <= cap[f.name];
      c.add(
        id,
        within,
        `${f.path}: ${gb(bytes)} in the agents' pool, ${within ? 'within' : 'past'} its ${gb(cap[f.name])} share of the budget`,
        'free some of it, or raise [storage] budget',
        'warning',
      );
    }
    if (lexists(beforePool(f)))
      c.add(
        `${id}-before`,
        false,
        `${beforePool(f)} (${gb(io.bytes(beforePool(f)))}) is ${f.path} from before the pool, kept for you`,
        `once it works from the pool, and with the owner's OK: sudo rm -rf ${beforePool(f)}`,
        'warning',
      );
  }
}
