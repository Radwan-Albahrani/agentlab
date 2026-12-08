// Agent storage ([storage] mode): a shared folder or pool image, or one sparse image per person, kept at the size the
// config asks for. Its filesystem ([storage] filesystem) is btrfs, compressed (zstd) and grown or shrunk live; an image
// still on ext4 grows live but shrinks offline (its agents stop for the minute it takes), and moves to btrfs by itself
// (convert.ts: a background copy, switched over while its agents are idle).
import {
  closeSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { gigabytes, GIB } from '@agentlab/core/size-rules';
import { Budget } from '@agentlab/core/storage';
import { basename, dirname, join } from 'node:path';
import { agentDir, notAFolder, refused } from '../../agents/index.ts';
import { person, type AgentCfg, type Cluster } from '../../../utils/config.ts';
import { deploy } from '../../stacks/index.ts';
import {
  clock,
  exists,
  Failed,
  isDir,
  isMount,
  isObject,
  loadObject,
  Plan,
  readText,
  run,
  sizeBytes,
  warn,
  which,
  writeAtomic,
  type Sleep,
} from '../../../utils/util.ts';

export const SUBDIRS = ['home', 'workspace', 'linuxbrew'];
export const HEADROOM = 1.1; // a disk shrinks only to where its data leaves this much room
export const STOP_WAIT_S = 180; // Coolify stops a service asynchronously
export const MOUNT_OPTIONS = { ext4: 'loop,noatime', btrfs: 'loop,noatime,compress=zstd:1' } as const;
export type Filesystem = keyof typeof MOUNT_OPTIONS;

// One disk image to keep mounted, and the stacks whose containers use it.
export interface Unit {
  name: string;
  image: string;
  mount: string;
  size: string;
  stacks: string[];
}

export interface Usage {
  size: number;
  used: number;
  avail: number;
}

// resize2fs's record of every block a shrink overwrote: while it exists, the shrink may not have finished.
export function undoFile(img: string): string {
  return `${img}.shrink-undo`;
}

function existing(path: string): string {
  let p = path;
  while (!exists(p)) p = dirname(p);
  return p;
}

// Size of the filesystem the disk images live on.
export function hostBytes(cfg: Cluster): number {
  const s = statfsSync(existing(`${cfg.data}/disks`));
  return s.blocks * s.bsize;
}

export function reserveBytes(cfg: Cluster, total: number): number {
  const r = cfg.storage.host_reserve || '15%';
  return r.endsWith('%') ? Math.floor((total * Number(r.slice(0, -1))) / 100) : sizeBytes(r);
}

// person_size "auto": the host disk minus its reserve and the fixed person_sizes, split evenly (whole GiB).
export function autoSize(cfg: Cluster, owners: Set<string>): string {
  const fixed = cfg.person_sizes;
  const total = io.hostBytes(cfg);
  const rest =
    total -
    reserveBytes(cfg, total) -
    [...owners].filter((o) => o in fixed).reduce((sum, o) => sum + sizeBytes(fixed[o]), 0);
  const count = Math.max(1, [...owners].filter((o) => !(o in fixed)).length);
  const share = Math.floor(Math.floor(rest / count) / GIB);
  if (share < 1) {
    throw new Failed('[storage] person_size "auto": nothing is left for people after host_reserve and person_sizes');
  }
  return `${share}g`;
}

// The shared pool's size: the storage budget, whole (pool_size only turns the pool image on).
export function poolSize(cfg: Cluster): string {
  return `${Math.floor(sizeBytes(cfg.storage.budget) / GIB)}g`;
}

// The images to keep mounted; [] for a plain shared folder.
export function units(cfg: Cluster): Unit[] {
  const { storage: st, data } = cfg;
  if (st.mode === 'shared') {
    if (!st.pool_size) return [];
    return [
      {
        name: 'pool',
        image: st.pool_image,
        mount: `${data}/agents`,
        size: poolSize(cfg),
        stacks: stacksOf(cfg, cfg.agents),
      },
    ];
  }
  const sizes = cfg.person_sizes;
  const owners = new Map(cfg.agents.map((a) => [person(a.owner), a.owner]));
  const def = st.person_size === 'auto' ? autoSize(cfg, new Set(owners.values())) : st.person_size;
  const out = new Map<string, Unit>();
  for (const a of cfg.agents) {
    const slug = person(a.owner);
    out.set(slug, {
      name: slug,
      image: `${data}/disks/${slug}.img`,
      mount: `${data}/people/${slug}`,
      size: sizes[owners.get(slug) ?? ''] ?? def,
      stacks: stacksOf(
        cfg,
        cfg.agents.filter((b) => person(b.owner) === slug),
      ),
    });
  }
  return [...out.values()];
}

// The stacks whose containers mount these agents' folders: the agents and their companions.
function stacksOf(cfg: Cluster, agents: AgentCfg[]): string[] {
  const ids = new Set(agents.map((a) => a.id));
  return [
    ...[...ids].sort().map((i) => `agentlab-agent-${i}`),
    ...cfg.companions.filter((c) => ids.has(c.agent)).map((c) => `agentlab-companion-${c.name}`),
  ];
}

export function label(name: string): string {
  return `al-${name}`.slice(0, 16); // ext4 labels hold 16 bytes (btrfs more: the same label either way)
}

export function loopDevice(img: string): string | null {
  const [, out] = run(['losetup', '-j', img], { check: false });
  return out ? (out.split(':')[0] ?? null) : null;
}

// The image's filesystem: 'btrfs', 'ext4', or '' for none.
export function fsType(img: string): string {
  const [rc, out] = run(['blkid', '-o', 'value', '-s', 'TYPE', img], { check: false });
  return rc === 0 ? out.trim() : '';
}

export function hasFilesystem(img: string): boolean {
  return Boolean(fsType(img));
}

export function mountOptions(img: string): string {
  const fs = fsType(img);
  return fs === 'btrfs' || fs === 'ext4' ? MOUNT_OPTIONS[fs] : MOUNT_OPTIONS.ext4;
}

export function mountedFrom(mnt: string): string {
  return run(['findmnt', '-n', '-o', 'SOURCE', mnt], { check: false })[1].trim();
}

function truncate(path: string, size: number, create = false): void {
  const fd = openSync(path, create ? 'w' : 'r+');
  try {
    ftruncateSync(fd, size);
  } finally {
    closeSync(fd);
  }
}

// Seams the tests replace: what the host's filesystems say.
export const io = {
  isMount,
  hostBytes,
  usage: (path: string): Usage | null => usage(path),
};

// Plan what the disk needs; true when it is ext4 and the config wants btrfs: it is to be converted (convert.ts).
export async function ensureUnit(cfg: Cluster, u: Unit, plan: Plan): Promise<boolean> {
  const { image: img, mount: mnt } = u;
  const want = sizeBytes(u.size);
  if (!exists(img)) {
    if (io.isMount(mnt)) {
      warn(`${mnt} is already a mount but ${img} does not exist; leaving it alone`);
      return false;
    }
    const fs = cfg.storage.filesystem;
    await plan.do(`create the ${u.size} ${u.name} disk (${img}, ${fs})`, null, () => {
      create(img, want, u.name, fs);
    });
  } else if (fsType(img) === 'ext4' && cfg.storage.filesystem === 'btrfs' && !exists(undoFile(img))) {
    if (!io.isMount(mnt))
      await plan.do(`mount the ${u.name} disk at ${mnt}`, null, () => {
        mount(img, mnt);
      });
    return true; // resized, if asked, once it is btrfs: live
  } else if (exists(undoFile(img))) {
    if (io.isMount(mnt)) {
      warn(`${undoFile(img)} is left from a shrink, but ${mnt} is mounted; leaving both alone`);
      return false;
    }
    await plan.do(`roll back the interrupted shrink of the ${u.name} disk`, null, () => {
      rollBack(img);
    });
  } else {
    const have = statSync(img).size;
    if (want > have) {
      await plan.do(`grow the ${u.name} disk ${Math.floor(have / GIB)} -> ${Math.floor(want / GIB)} GiB`, null, () => {
        grow(img, mnt, want);
      });
    } else if (want < have && u.name === 'pool') {
      // the shared pool holds everyone's agents and never shrinks by itself
      warn(`the pool disk is ${Math.floor(have / GIB)} GiB, more than [storage] budget (${u.size}); left as it is`);
    } else if (want < have) {
      await shrink(cfg, u, have, want, plan);
    }
  }
  if (io.isMount(mnt)) {
    const dev = exists(img) ? loopDevice(img) : null;
    if (dev === null || mountedFrom(mnt) !== dev) {
      warn(`${mnt} is mounted from ${mountedFrom(mnt) || 'something else'}, not ${img}; leaving it alone`);
    }
    return false;
  }
  await plan.do(`mount the ${u.name} disk at ${mnt}`, null, () => {
    mount(img, mnt);
  });
  return false;
}

// Plan the disks and the agents' folders; the disks to convert to btrfs (apply starts convert.ts on each).
export async function ensure(cfg: Cluster, plan: Plan): Promise<Unit[]> {
  const toConvert: Unit[] = [];
  for (const u of units(cfg)) if (await ensureUnit(cfg, u, plan)) toConvert.push(u);
  for (const a of cfg.agents) {
    for (const sub of ['', ...SUBDIRS]) {
      const path = sub ? join(a.path, sub) : a.path;
      if (!isDir(path))
        await plan.do(`create ${path}`, null, () => {
          refused(() => {
            ownedDir(a.path, sub);
          });
        });
    }
  }
  return toConvert;
}

export function create(img: string, size: number, name: string, filesystem: Filesystem): void {
  mkdirSync(dirname(img), { recursive: true });
  if (exists(img) && hasFilesystem(img)) throw new Failed(`${img} already holds a filesystem; refusing to format it`);
  truncate(img, size, true);
  if (filesystem === 'btrfs') run(['mkfs.btrfs', '-q', '-L', label(name), img]);
  else run(['mkfs.ext4', '-q', '-m', '0', '-L', label(name), img]);
}

// A larger image, its filesystem grown into it: live when mounted (a btrfs image not mounted grows when it is).
export function grow(img: string, mnt: string, size: number): void {
  const btrfs = fsType(img) === 'btrfs';
  truncate(img, size);
  const dev = io.isMount(mnt) ? loopDevice(img) : null;
  if (dev) {
    run(['losetup', '-c', dev]);
    run(btrfs ? ['btrfs', 'filesystem', 'resize', 'max', mnt] : ['resize2fs', dev]);
  } else if (!btrfs) {
    run(['e2fsck', '-f', '-p', img], { check: false });
    run(['resize2fs', img]);
  }
}

function gib0(n: number): string {
  return gigabytes(n, 0);
}

// Shrink toward `want`, never below the data plus HEADROOM; skips while one of its agents is mid-turn or the host
// lacks room for the blocks the shrink moves (once inside the image, once in the undo file).
export async function shrink(cfg: Cluster, u: Unit, have: number, want: number, plan: Plan): Promise<void> {
  const use = io.isMount(u.mount) ? io.usage(u.mount) : null;
  if (use === null) {
    warn(`${u.name} disk is not mounted, so its data cannot be measured; it shrinks on an apply once it is`);
    return;
  }
  const least = Math.ceil(Math.floor(use.used * HEADROOM) / GIB) * GIB;
  const target = Math.max(want, least);
  if (have - target < GIB) {
    // not worth stopping anyone for
    if (target > want)
      warn(`${u.name} disk holds ${gib0(use.used)} GiB, so it stays ${Math.floor(have / GIB)} GiB, not ${u.size}`);
    return;
  }
  if (fsType(u.image) === 'btrfs') {
    // live: nobody stops, and a shrink that won't fit changes nothing
    if (target > want)
      warn(
        `${u.name} disk holds ${gib0(use.used)} GiB, so it shrinks to ${Math.floor(target / GIB)} GiB, not ${u.size}`,
      );
    await plan.do(
      `shrink the ${u.name} disk ${Math.floor(have / GIB)} -> ${Math.floor(target / GIB)} GiB (live)`,
      null,
      () => {
        shrinkLive(u, target);
      },
    );
    return;
  }
  const busy = cfg.agents
    .filter((a) => u.stacks.includes(`agentlab-agent-${a.id}`) && deploy.agentBusy(cfg, a))
    .map((a) => a.id);
  if (busy.length) {
    warn(`${u.name} disk: ${busy.join(', ')} mid-turn, so it shrinks on the next apply`);
    return;
  }
  const room = 2 * Math.min(use.used, have - target) + GIB;
  const hostUse = io.usage(dirname(u.image));
  const free = hostUse ? hostUse.avail : 0;
  if (free < room) {
    warn(`${u.name} disk: shrinking it safely needs ${gib0(room)} GiB free on the host, which has ${gib0(free)}`);
    return;
  }
  if (target > want)
    warn(`${u.name} disk holds ${gib0(use.used)} GiB, so it shrinks to ${Math.floor(target / GIB)} GiB, not ${u.size}`);
  const stops = u.stacks.length ? ` (stops ${u.stacks.join(', ')} for a few minutes)` : '';
  await plan.do(
    `shrink the ${u.name} disk ${Math.floor(have / GIB)} -> ${Math.floor(target / GIB)} GiB${stops}`,
    null,
    () => shrinkOffline(cfg, u, target),
  );
}

// A btrfs disk shrunk while mounted and in use: btrfs moves the data out of the cut-off end (refusing, with nothing
// changed, when it won't fit), then the image is cut to match.
export function shrinkLive(u: Unit, want: number): void {
  const dev = loopDevice(u.image);
  if (!dev || !io.isMount(u.mount))
    throw new Failed(`${u.name} disk is not mounted; it shrinks live on an apply once it is`);
  const [rc, out] = run(['btrfs', 'filesystem', 'resize', String(want), u.mount], { check: false });
  if (rc) throw new Failed(`${u.name} disk was not shrunk (its data is as it was): ${out.slice(-300)}`);
  truncate(u.image, want); // the filesystem ends here now
  run(['losetup', '-c', dev]);
}

// A host that mounts the image from fstab mounts it as btrfs now, compressed, with no boot-time fsck.
export function fstabBtrfs(img: string, path = '/etc/fstab'): void {
  const text = readText(path);
  if (text === undefined) return;
  const lines = text.split(/(?<=\n)/).filter((l) => l !== '');
  const out = lines.map((line) => {
    const cols = line.split(/\s+/).filter(Boolean);
    if (cols.length >= 4 && !line.trimStart().startsWith('#') && cols[0] === img && cols[2] === 'ext4') {
      const opts = [...(cols[3] ?? '').split(',').filter((o) => !o.startsWith('compress')), 'compress=zstd:1'];
      return `${cols[0]}  ${cols[1]}  btrfs  ${opts.join(',')}  0  0\n`;
    }
    return line;
  });
  if (out.join('') !== lines.join('')) writeAtomic(path, out.join(''));
}

export async function waitStopped(cfg: Cluster, stacks: string[], sleep: Sleep = clock.sleep): Promise<void> {
  for (let i = 0; i < Math.floor(STOP_WAIT_S / 3); i++) {
    if (!stacks.some((s) => deploy.stackContainers(cfg, s).some((c) => c.state === 'running'))) return;
    await sleep(3);
  }
  throw new Failed(`${stacks.join(', ')} did not stop within ${STOP_WAIT_S} s`);
}

// Running containers that mount the disk (or a folder on it) besides the stacks a shrink stops: the hub mounts every
// person's disk, so while it runs the disk can't be unmounted.
export function holders(mnt: string): string[] {
  const [rc, ids] = run(['docker', 'ps', '-q'], { check: false });
  const list = ids.split(/\s+/).filter(Boolean);
  if (rc || !list.length) return [];
  const [rc2, out] = run(['docker', 'inspect', '-f', '{{.Id}} {{range .Mounts}}{{.Source}}|{{end}}', ...list], {
    check: false,
  });
  if (rc2) return [];
  const held: string[] = [];
  for (const line of out.split('\n')) {
    const at = line.indexOf(' ');
    const cid = at < 0 ? line : line.slice(0, at);
    const sources = at < 0 ? '' : line.slice(at + 1);
    if (sources.split('|').some((s) => s === mnt || s.startsWith(`${mnt}/`))) held.push(cid.slice(0, 12));
  }
  return held;
}

// The disk unmounted everywhere, and proven so before anything works on it offline: mounts other namespaces kept
// (systemd's services) are unmounted there too, and the loop device, which detaches with the last mount, must be gone.
export async function unmount(mnt: string, img: string, sleep: Sleep = clock.sleep): Promise<void> {
  const majmin = device(mnt);
  const [rc, out] = run(['umount', mnt], { check: false });
  if (rc) throw new Failed(`umount ${mnt} failed (${rc}): ${out.slice(-200)}; ${whoHolds(mnt)}`);
  for (const [pid, target] of mountedElsewhere(majmin))
    run(['nsenter', '-t', pid, '-m', 'umount', target], { check: false });
  for (let i = 0; i < 20; i++) {
    if (!loopDevice(img)) return;
    await sleep(0.5);
  }
  const left = mountedElsewhere(majmin)
    .map(([p, t]) => `${t} (pid ${p})`)
    .join(', ');
  throw new Failed(`${img} is still in use after unmounting it: ${left || 'its loop device stays attached'}`);
}

// 'major:minor' of the filesystem holding `path`, as /proc/<pid>/mountinfo names it.
export function device(path: string): string {
  const dev = statSync(path).dev;
  const major = ((dev >> 8) & 0xfff) | (Math.floor(dev / 2 ** 32) & ~0xfff);
  const minor = (dev & 0xff) | ((dev >> 12) & 0xfff00);
  return `${major}:${minor}`;
}

// [pid, mount point] of each mount of the device `majmin` in another mount namespace, one process per namespace,
// deepest mount points first (bind mounts of folders on it too).
export function mountedElsewhere(majmin: string, proc = '/proc'): [string, string][] {
  const seen = new Set<string>();
  const out: [string, string][] = [];
  const pids = readdirSync(proc)
    .filter((p) => /^\d+$/.test(p))
    .sort((a, b) => Number(a) - Number(b));
  for (const pid of pids) {
    let ns: string;
    let info: string[];
    try {
      ns = readlinkSync(`${proc}/${pid}/ns/mnt`);
      info = readFileSync(`${proc}/${pid}/mountinfo`, 'utf8').split('\n');
    } catch {
      continue;
    }
    if (seen.has(ns)) continue;
    seen.add(ns);
    const targets = info
      .map((line) => line.split(/\s+/))
      .filter((cols) => cols.length > 4 && cols[2] === majmin)
      .map((cols) => cols[4] ?? '');
    targets.sort((a, b) => b.split('/').length - a.split('/').length);
    out.push(...targets.map((t): [string, string] => [pid, t]));
  }
  return out;
}

// What keeps a disk busy: mounts inside it, and the processes with files on it.
function whoHolds(mnt: string): string {
  const [, mounts] = run(['findmnt', '-rn', '-o', 'TARGET'], { check: false });
  const inside = mounts.split(/\s+/).filter((m) => m.startsWith(`${mnt}/`));
  if (!which('fuser')) run(['apt-get', 'install', '-y', '-q', 'psmisc'], { check: false, timeout: 180 });
  const [rc, who] = run(['fuser', '-m', mnt], { check: false });
  let procs: string;
  if (rc === 127) {
    procs = 'unknown (fuser could not be installed)';
  } else {
    const after = who.includes(':') ? who.slice(who.indexOf(':') + 1) : who;
    procs = [...after.matchAll(/\b(\d+)/g)].map((m) => processOf(Number(m[1]))).join('; ') || 'none';
  }
  return `mounts inside it: ${inside.join(', ') || 'none'}; processes using it: ${procs.slice(-600)}`;
}

// `pid` as someone can recognise it: its command line and container, or this very agentctl.
export function processOf(pid: number): string {
  if (pid === process.pid) return `${pid} (this agentctl)`;
  let cmd: string;
  let ids: string[];
  try {
    cmd = readFileSync(`/proc/${pid}/cmdline`).toString('utf8').replaceAll('\0', ' ').trim().slice(0, 120);
    ids = readFileSync(`/proc/${pid}/cgroup`, 'utf8').match(/[0-9a-f]{64}/g) ?? [];
  } catch {
    return `${pid} (gone)`;
  }
  let where = '';
  const last = ids.at(-1);
  if (last) {
    const [, name] = run(['docker', 'inspect', '-f', '{{.Name}}', last], { check: false });
    where = ` in container ${name.trim().replace(/^\/+/, '') || last.slice(0, 12)}`;
  }
  return `${pid} ${cmd}${where}`;
}

// Stop whatever uses the disk, then shrink its filesystem offline with an undo file, check it, and only then cut the
// image. Any failure rolls the filesystem back; the disk is always remounted (unless a roll back failed, when nothing
// touches it again until a person looks) and its stacks restarted.
export async function shrinkOffline(cfg: Cluster, u: Unit, want: number, sleep: Sleep = clock.sleep): Promise<void> {
  const { image: img, mount: mnt } = u;
  const undo = undoFile(img);
  const quiet = new Plan(false);
  const running = u.stacks.filter((s) => deploy.stackContainers(cfg, s).some((c) => c.state === 'running'));
  const wasMounted = io.isMount(mnt);
  let intact = true;
  let held: string[] = [];
  try {
    for (const s of running) await deploy.stop(cfg, s, quiet);
    await waitStopped(cfg, running, sleep);
    if (wasMounted) {
      held = holders(mnt); // just those containers (the hub), not their whole stack: the edge and gate stay up
      if (held.length) run(['docker', 'stop', ...held]);
      await unmount(mnt, img, sleep); // fails while anything still holds a file there, before anything changed
    }
    const [rc, out] = run(['e2fsck', '-f', '-p', img], { check: false });
    if (rc >= 4) throw new Failed(`${img} needs a manual e2fsck: ${out.slice(-300)}`);
    if (exists(undo)) unlinkSync(undo); // resize2fs will not overwrite one; the check above found the filesystem whole
    try {
      // Through a loop device, which resize2fs cannot cut: the image's tail holds the old copies of moved blocks until
      // the end, and the undo file only records overwritten ones.
      const dev = run(['losetup', '--find', '--show', img])[1].trim();
      try {
        run(['resize2fs', '-z', undo, dev, `${Math.floor(want / 1024)}K`]); // refuses, changing nothing, if it won't fit
      } finally {
        run(['losetup', '-d', dev], { check: false });
      }
      const [rc2, out2] = run(['e2fsck', '-f', '-n', img], { check: false });
      if (rc2) throw new Failed(`the shrunk filesystem did not check clean: ${out2.slice(-300)}`);
      if (fsBytes(img) > want) throw new Failed(`the filesystem is still larger than ${Math.floor(want / GIB)} GiB`);
    } catch (error) {
      if (error instanceof Failed && exists(undo)) {
        intact = false;
        rollBack(img);
        intact = true;
      }
      throw error;
    }
    unlinkSync(undo);
    truncate(img, want); // past the end of the checked filesystem
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    warn(`${u.name} disk was not shrunk; its data is as it was: ${error.message}`);
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- a failed rollBack above leaves it false
    if (!intact)
      warn(`${img} could not be rolled back: it stays unmounted with ${undo}; run e2undo ${undo} ${img} by hand`);
  } finally {
    await bringBack(cfg, u, running, held, intact, wasMounted, quiet);
  }
}

// Undo the stops, each step on its own so one failure skips none of the others: the containers that only held the
// disk (the hub) always restart; the person's stacks only on their mounted disk, and not after a failed roll back.
export async function bringBack(
  cfg: Cluster,
  u: Unit,
  running: string[],
  held: string[],
  intact: boolean,
  wasMounted: boolean,
  quiet: Plan,
): Promise<void> {
  const { image: img, mount: mnt } = u;
  if (intact && wasMounted && !io.isMount(mnt)) {
    const [rc, out] = run(['mount', '-o', mountOptions(img), img, mnt], { check: false });
    if (rc) warn(`${u.name} disk could not be mounted again: ${out.slice(-300)}`);
  }
  if (held.length) {
    const [rc, out] = run(['docker', 'start', ...held], { check: false });
    if (rc) warn(`could not start ${held.join(', ')} again: ${out.slice(-300)}; run docker start ${held.join(' ')}`);
  }
  if (!intact) return;
  if (wasMounted && !io.isMount(mnt)) {
    if (running.length)
      warn(`${running.join(', ')} stay stopped: ${mnt} is not mounted (agentctl apply mounts it and starts them)`);
    return;
  }
  for (const s of running) {
    try {
      await deploy.start(cfg, s, quiet);
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      warn(`${s} could not be started again: ${error.message}`);
    }
  }
}

// After a shrink stopped partway: a filesystem that still checks clean is kept as it is; otherwise its undo file puts
// it back as it was before the shrink.
export function rollBack(img: string): void {
  const undo = undoFile(img);
  if (run(['e2fsck', '-f', '-n', img], { check: false })[0] === 0) {
    unlinkSync(undo);
    return;
  }
  run(['e2undo', undo, img]);
  const [rc, out] = run(['e2fsck', '-f', '-p', img], { check: false });
  if (rc >= 4) throw new Failed(`${img} needs a manual e2fsck after rolling back: ${out.slice(-300)}`);
  unlinkSync(undo);
}

// Size of the ext4 filesystem in the image, from its superblock.
export function fsBytes(img: string): number {
  const [, out] = run(['dumpe2fs', '-h', img], { check: false }); // prints the superblock even when it fails further on
  const field = new Map<string, string>();
  for (const line of out.split('\n')) {
    const at = line.indexOf(':');
    if (at >= 0) field.set(line.slice(0, at), line.slice(at + 1).trim());
  }
  const count = Number(field.get('Block count'));
  const size = Number(field.get('Block size'));
  if (!Number.isFinite(count) || !Number.isFinite(size) || !field.has('Block count') || !field.has('Block size')) {
    throw new Failed(`no ext4 superblock readable in ${img}: ${out.slice(-300)}`);
  }
  return count * size;
}

export function mount(img: string, mnt: string): void {
  mkdirSync(mnt, { recursive: true });
  if (readdirSync(mnt).length)
    throw new Failed(`${mnt} is not empty but its disk is not mounted there; move its contents aside first`);
  if (fsType(img) === 'btrfs') run(['modprobe', 'btrfs'], { check: false }); // a module in WSL's kernel, loaded on first use
  run(['mount', '-o', mountOptions(img), img, mnt]);
  if (fsType(img) === 'btrfs') run(['btrfs', 'filesystem', 'resize', 'max', mnt]); // takes up an image grown unmounted
}

// The agent's folder (its parents root's) or `sub` in it, owned by the agent; never made through a link in its files.
function ownedDir(agentPath: string, sub: string): void {
  if (!sub) {
    mkdirSync(dirname(agentPath), { recursive: true });
    agentDir(dirname(agentPath), basename(agentPath)).close();
  } else agentDir(agentPath, sub).close();
}

// An agent's busy databases (T3's SQLite, its Docker's volumes): copy-on-write would fragment them with every write.
export const NOCOW = ['home/.t3/userdata', 'home/.local/share/docker'];

// The filesystem of an open folder; `stat` and `lsattr` run in it, so no path the agent can relink is resolved.
function filesystemOf(dir: SafeFolder): string {
  return run(['stat', '-f', '-c', '%T', '.'], { check: false, cwd: dir.proc })[1].trim();
}

// `rel` below `base` (an agent's folder) on btrfs, without the no-copy-on-write flag yet (a missing folder is made
// with it). A link or a file in the way throws NotAFolder.
export function wantsNocow(base: string, rel: string): boolean {
  let dir: SafeFolder;
  try {
    dir = new SafeFolder(base, rel);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw notAFolder(base, rel, error);
    // not there yet: the filesystem of the agent's folder, or of what will hold it, which no agent can relink
    return run(['stat', '-f', '-c', '%T', existing(base)], { check: false })[1].trim() === 'btrfs';
  }
  try {
    if (filesystemOf(dir) !== 'btrfs') return false;
    const [rc, out] = run(['lsattr', '-d', '.'], { check: false, cwd: dir.proc });
    return !rc && !(out.split(' ')[0] ?? '').includes('C');
  } finally {
    dir.close();
  }
}

// Missing parts are made owned by the agent, as Docker would otherwise make them root's.
export function nocow(base: string, rel: string): void {
  using dir = agentDir(base, rel);
  run(['chattr', '+C', '.'], { cwd: dir.proc });
}

// The filesystem mounted at path as it is in use ('btrfs', 'ext4'), '' when nothing is.
export function mountFs(path: string, mounts = '/proc/self/mounts'): string {
  let fs = '';
  for (const line of (readText(mounts) ?? '').split('\n')) {
    const fields = line.split(/\s+/);
    if (fields.length > 2 && fields[1] === path) fs = fields[2] ?? ''; // the last mount at a path is the one in use
  }
  return fs;
}

// {size, used, avail} bytes of the filesystem holding path (null when the path is missing).
export function usage(path: string): Usage | null {
  if (!exists(path)) return null;
  const s = statfsSync(path);
  const size = s.blocks * s.bsize;
  return { size, used: size - s.bfree * s.bsize, avail: s.bavail * s.bsize };
}

// ({agent: bytes its folder takes on disk}, when measured) from the host watcher's last scan, as the hub's Storage
// screen shows them (btrfs: after compression, shared data once); nothing until a scan measured that way.
export function stored(cfg: Cluster): [Map<string, number>, number] {
  const scan = loadObject(`${cfg.data}/hub/watch/usage.json`)['scan'];
  if (!isObject(scan) || !scan['stored']) return [new Map<string, number>(), 0];
  const items = Array.isArray(scan['items']) ? (scan['items'] as unknown[]).filter(isObject) : [];
  const out = new Map<string, number>();
  for (const i of items) if (i['path'] === '') out.set(String(i['agent']), Number(i['bytes']));
  return [out, Number(scan['at'] ?? 0)];
}

// The disk budget as the watcher last measured it, null before its first measurement.
export function budget(cfg: Cluster): Budget | null {
  const got = Budget.safeParse(loadObject(`${cfg.data}/hub/watch/usage.json`)['budget']);
  return got.success ? got.data : null;
}

export function du(path: string): number {
  const [, out] = run(['du', '-sxb', path], { check: false });
  const first = out.split(/\s+/)[0] ?? '';
  return /^\d+$/.test(first) ? Number(first) : 0;
}

// Deletes one agent's folder; a per-person disk stays (the owner's other agents, or a later agent, use it).
export async function removeAgentFiles(a: AgentCfg, plan: Plan): Promise<void> {
  if (isDir(a.path))
    await plan.do(`delete ${a.path}`, null, () => {
      rmSync(a.path, { recursive: true, force: true });
    });
}
