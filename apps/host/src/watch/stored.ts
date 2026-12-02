// Bytes stored on disk per folder of a btrfs tree: after compression, each shared extent (reflinked worktrees, Docker
// layers, hard links) counted once, for the folder that reaches it first. compsize's measure, in one walk.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { dlopen, FFIType, ptr } from 'bun:ffi';

export const TREE_SEARCH = 0xd0009411n; // BTRFS_IOC_TREE_SEARCH: _IOWR(0x94, 17, 4096 bytes)
export const KEY_SIZE = 104; // btrfs_ioctl_search_key: 7 u64, 4 u32, 4 u64
export const HEADER_SIZE = 32; // btrfs_ioctl_search_header: transid, objectid, offset (u64), type, len (u32)
export const EXTENT_SIZE = 21; // btrfs_file_extent_item up to its type: generation, ram_bytes, 3 bytes, a u16
export const EXTENT_DATA = 108;
export const INLINE = 0;
const REGULAR = EXTENT_SIZE + 4 * 8; // a regular or preallocated extent: disk_bytenr, disk_num_bytes, offset, num_bytes
const MAX = 0xffffffffffffffffn;
const BUF = 4096;

// ioctl(fd, request, buffer) -> its return value (-1 on an error); the real one is libc's, through bun:ffi.
export type Ioctl = (fd: number, request: bigint, buf: Uint8Array) => number;

let libc: Ioctl | undefined;
export const ioctl: Ioctl = (fd, request, buf) => {
  // opened on first use: the tests never need it
  libc ??= (() => {
    try {
      const lib = dlopen('libc.so.6', {
        ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      });
      return (f: number, r: bigint, b: Uint8Array) => lib.symbols.ioctl(f, r, ptr(b));
    } catch {
      return () => -1; // no glibc here: nothing reads as btrfs, so the breakdown falls back to du
    }
  })();
  return libc(fd, request, buf);
};

// Writes the search key for inode `ino` from `offset` (file extent items only).
export function packKey(view: DataView, ino: bigint, offset: bigint): void {
  const q = [0n, ino, ino, offset, MAX, 0n, MAX];
  q.forEach((v, i) => {
    view.setBigUint64(i * 8, v, true);
  });
  view.setUint32(56, EXTENT_DATA, true); // min_type
  view.setUint32(60, EXTENT_DATA, true); // max_type
  view.setUint32(64, BUF, true); // nr_items: as many as fit
  view.setUint32(68, 0, true);
  for (let i = 0; i < 4; i++) view.setBigUint64(72 + i * 8, 0n, true);
}

// Bytes on disk of inode `ino` in `fd`'s subvolume not yet in `seen` (extent addresses), or undefined off btrfs.
export function storedBytes(fd: number, ino: bigint, seen: Set<bigint>, io: Ioctl = ioctl): number | undefined {
  let total = 0;
  let offset = 0n;
  const buf = new Uint8Array(BUF);
  const view = new DataView(buf.buffer);
  for (;;) {
    buf.fill(0);
    packKey(view, ino, offset);
    if (io(fd, TREE_SEARCH, buf) < 0) return undefined;
    const found = view.getUint32(64, true);
    let pos = KEY_SIZE;
    let last = 0n;
    let inline = false;
    for (let i = 0; i < found; i++) {
      last = view.getBigUint64(pos + 16, true);
      const kind = view.getUint32(pos + 24, true);
      const size = view.getUint32(pos + 28, true);
      pos += HEADER_SIZE;
      if (kind === EXTENT_DATA) {
        if (buf[pos + 20] === INLINE) {
          inline = true;
          total += size - EXTENT_SIZE;
        } else {
          const at = view.getBigUint64(pos + EXTENT_SIZE, true);
          const length = view.getBigUint64(pos + EXTENT_SIZE + 8, true);
          if (at && !seen.has(at)) {
            seen.add(at);
            total += Number(length);
          }
        }
      }
      pos += size;
    }
    // an inline extent is a file's only one; room left for another item means none was left out
    if (!found || inline || last === MAX || BUF - pos >= HEADER_SIZE + REGULAR) return total;
    offset = last + 1n;
  }
}

const DIR = constants.O_RDONLY | constants.O_DIRECTORY;

// Whether `path` is on btrfs and readable this way (root): a search on its own inode works.
export function isBtrfs(path: string, io: Ioctl = ioctl): boolean {
  let fd: number;
  try {
    fd = openSync(path, DIR);
  } catch {
    return false;
  }
  try {
    return storedBytes(fd, BigInt(fstatSync(fd, { bigint: true }).ino), new Set(), io) !== undefined;
  } finally {
    closeSync(fd);
  }
}

// {folder relative to base ('' = base): bytes stored} for folders down to `depth`, deeper ones added to their ancestor
// at `depth`. `seen` carries extents already counted (across calls, so agents never count one twice); `skip` holds
// mount points left out (du -x).
export function walk(
  base: string,
  depth: number,
  seen: Set<bigint>,
  skip: ReadonlySet<string> = new Set(),
  io: Ioctl = ioctl,
): Record<string, number> {
  const sizes: Record<string, number> = {};
  const visit = (fd: number, rel: string, level: number): number => {
    let here = 0;
    let entries: string[];
    try {
      entries = readdirSync(`/proc/self/fd/${fd}`).sort();
    } catch {
      return 0;
    }
    for (const name of entries) {
      try {
        const at = `/proc/self/fd/${fd}/${name}`;
        const st = lstatSync(at, { bigint: true });
        if (st.isDirectory()) {
          const child = rel ? `${rel}/${name}` : name;
          if (skip.has(join(base, child))) continue;
          const sub = openSync(at, DIR | constants.O_NOFOLLOW);
          try {
            here += visit(sub, child, level + 1);
          } finally {
            closeSync(sub);
          }
        } else {
          here += storedBytes(fd, st.ino, seen, io) ?? 0; // files, and symlinks (a target is stored inline)
        }
      } catch {
        continue;
      }
    }
    if (level <= depth) sizes[rel] = here;
    return here;
  };
  const fd = openSync(base, DIR);
  try {
    if (fstatSync(fd).isDirectory()) visit(fd, '', 0);
  } finally {
    closeSync(fd);
  }
  return sizes;
}
