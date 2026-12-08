// The disk images in <data>/disks, each with whom it serves: `agentctl disk list | peek | remove`. An image no
// configured person's agents use is left alone until someone acts: agentlab never deletes a disk by itself.
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { gigabytes } from '@agentlab/core/size-rules';
import { person, type Cluster } from '../../../utils/config.ts';
import * as convert from './convert.ts';
import * as disks from './disks.ts';
import { clock, errorText, Failed, isDir, Needs, needRoot, run, say, writeJson } from '../../../utils/util.ts';

export const ARCHIVE = 'archive'; // <data>/archive: where "archive instead" moves an image
export const PEEK_DEPTH = 2;

export interface Image {
  person: string; // its name: the owner's slug
  path: string;
  real: number; // bytes it takes on the host's disk (an image is sparse: `ls` shows its full size)
  size: number; // its apparent size: what the disk inside it can hold
  changed: number; // last written
  agents: string[]; // the configured agents on it; [] = not used by any agent
}

// Every <person>.img in <data>/disks (a conversion's <name>.img.btrfs copy is the conversion's own).
export function listing(cfg: Cluster): Image[] {
  const on = new Map<string, string[]>();
  for (const a of cfg.agents) on.set(person(a.owner), [...(on.get(person(a.owner)) ?? []), a.id]);
  const perPerson = cfg.storage.mode === 'per-person';
  const pool = resolve(cfg.storage.pool_image || '.');
  const folder = `${cfg.data}/disks`;
  const names = isDir(folder)
    ? readdirSync(folder)
        .filter((n) => n.endsWith('.img'))
        .sort()
    : [];
  return names.map((n) => {
    const path = join(folder, n);
    const st = statSync(path);
    const name = n.slice(0, -'.img'.length);
    const agents = perPerson ? (on.get(name) ?? []) : path === pool ? cfg.agents.map((a) => a.id) : [];
    return { person: name, path, real: st.blocks * 512, size: st.size, changed: st.mtimeMs / 1000, agents };
  });
}

export function orphans(cfg: Cluster): Image[] {
  return listing(cfg).filter((i) => !i.agents.length);
}

export function removeCommand(name: string): string {
  return `sudo agentctl disk remove ${name}`;
}

export function gib(n: number): string {
  return `${gigabytes(n, 1)} GiB`;
}

export function day(t: number): string {
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// `agentctl disk list`.
export function show(cfg: Cluster): { images: Image[] } {
  const rows = listing(cfg);
  for (const i of rows) {
    const used = i.agents.length
      ? `used by ${i.agents.join(', ')}`
      : `not used by any agent: ${removeCommand(i.person)}`;
    say(`  ${i.person.padEnd(28)} ${gib(i.real)} on disk of ${gib(i.size)}  changed ${day(i.changed)}  ${used}`);
  }
  return { images: rows };
}

// The image `name`, when no configured agent uses it; else Failed saying why not.
function orphan(cfg: Cluster, name: string): Image {
  const image = listing(cfg).find((i) => i.person === name);
  if (!image) throw new Failed(`no disk image ${cfg.data}/disks/${name}.img`);
  if (image.agents.length)
    throw new Failed(`the ${name} disk is used by ${image.agents.join(', ')}: remove those agents first`);
  return image;
}

// Unmounted (its own mount point, left by its person's last agent) and detached, unless something has files open on
// it: then Failed, nothing touched.
async function free(cfg: Cluster, image: Image): Promise<void> {
  const mnt = `${cfg.data}/people/${image.person}`;
  if (disks.io.isMount(mnt)) {
    const [rc, users] = run(['fuser', '-m', mnt], { check: false });
    if (rc === 0 && users.trim()) throw new Failed(`${mnt} is in use (pids ${users.trim()}): nothing was changed`);
    await disks.unmount(mnt, image.path);
  }
  if (disks.loopDevice(image.path)) {
    throw new Failed(`${image.path} is still attached to a loop device (losetup -j): nothing was changed`);
  }
  const [rc, users] = run(['fuser', image.path], { check: false });
  if (rc === 0 && users.trim()) throw new Failed(`${image.path} is open (pids ${users.trim()}): nothing was changed`);
}

function compact(at: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
}

// `agentctl disk remove <person>`: an image no agent uses, deleted (or moved into `archive`).
export async function remove(
  cfg: Cluster,
  name: string,
  yes = false,
  dry = false,
  archive: string | null = null,
): Promise<Image> {
  const image = orphan(cfg, name);
  const what = `${image.path} (${gib(image.real)} on disk, last changed ${day(image.changed)})`;
  say(`  ${archive ? 'move' : 'DELETE'} ${what}${archive ? ` into ${archive}` : ''}`);
  if (dry) return image;
  if (!yes) throw new Needs(`this ${archive ? 'moves' : 'deletes'} the ${name} disk: re-run with --yes`);
  needRoot('agentctl disk remove');
  let done: string;
  try {
    await free(cfg, image);
    if (archive) {
      mkdirSync(archive, { recursive: true });
      const to = join(archive, `${name}-${compact(new Date(clock.now() * 1000))}.img`);
      run(['mv', '--', image.path, to]);
      done = `${name} disk archived to ${to}`;
    } else {
      unlinkSync(image.path);
      done = `${name} disk deleted`;
    }
  } catch (error) {
    // on the hub's feed too: it may have been asked for there
    await convert.event(cfg, `${name} disk not removed`, errorText(error).slice(0, 300), false);
    const failed = new Failed(`the ${name} disk was not removed: ${errorText(error)}`);
    failed.cause = error;
    throw failed;
  }
  try {
    rmdirSync(`${cfg.data}/people/${name}`); // its empty mount point
  } catch {
    // not there, or not empty
  }
  try {
    unlinkSync(`${cfg.data}/state/convert-${name}.json`); // a finished conversion's record
  } catch {
    // none
  }
  await convert.event(cfg, done, `${gib(image.real)} given back to the host`);
  say(`  ${done}`);
  return image;
}

export function peekPath(cfg: Cluster, name: string): string {
  return `${cfg.data}/hub/watch/peek/${name}.json`;
}

export interface Folder {
  path: string;
  bytes: number;
}

export interface Peek {
  person: string;
  at: number;
  fs: string;
  folders: Folder[]; // the largest first
}

// `agentctl disk peek <person>`: an unused image's top folders and their sizes, read through a read-only mount that is
// gone again after; saved for the hub's Storage page too.
export async function peek(cfg: Cluster, name: string): Promise<Peek> {
  const image = orphan(cfg, name);
  needRoot('agentctl disk peek');
  await free(cfg, image); // never a second mount of a filesystem that is live somewhere
  const mnt = mkdtempSync(join(tmpdir(), `agentlab-peek-${name}-`));
  const folders: Folder[] = [];
  let fs = '';
  try {
    fs = disks.fsType(image.path);
    const opts = fs === 'ext4' ? 'loop,ro,noload' : 'loop,ro'; // noload: never replays an ext4 journal
    run(['mount', '-o', opts, image.path, mnt]);
    let out: string;
    try {
      [, out] = run(['du', '-x', '-B1', `--max-depth=${PEEK_DEPTH}`, mnt], { check: false, timeout: 600 });
    } finally {
      run(['umount', mnt], { check: false });
    }
    for (const line of out.split('\n')) {
      const at = line.indexOf('\t');
      if (at < 0) continue;
      const size = line.slice(0, at);
      const rel = relative(mnt, line.slice(at + 1)) || '.';
      if (/^\d+$/.test(size) && rel !== '.') folders.push({ path: rel, bytes: Number(size) });
    }
  } finally {
    try {
      rmdirSync(mnt);
    } catch {
      // still mounted: left for a person to look at
    }
  }
  folders.sort((a, b) => b.bytes - a.bytes);
  const got: Peek = { person: name, at: clock.now(), fs, folders: folders.slice(0, 40) };
  mkdirSync(resolve(peekPath(cfg, name), '..'), { recursive: true });
  writeJson(peekPath(cfg, name), got);
  for (const x of folders.slice(0, 20)) say(`  ${gib(x.bytes).padStart(10)}  ${x.path}`);
  return got;
}
