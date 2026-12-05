// A companion's spool folder, which the companion controls: any part of a path in it may be a link, swapped at any
// moment. So the service never checks a path and then uses it: it opens the file (or each folder) once and checks
// where that handle really is (the kernel's own path for it, /proc/self/fd), and writes a file through a folder's
// handle (/proc/self/fd/<folder>/<name>, as openat would), so a link swapped in after a check hands over or overwrites
// nothing outside the folder.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';

const { O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = constants;

// The service's own copies of what goes to and comes from a transport: in the spool, which no companion mounts, beside
// the companions' folders (a companion's name can't be this).
export const STAGING = '.staging';
export const STAGING_KEPT_MS = 60 * 60_000; // older than this, a copy is left over from a send or read cut short

// Removes the staging copies not changed for `olderThanMs` (0: all of them, at start, before any is in use); the names
// removed.
export function clearStaging(spool: string, olderThanMs: number, now = Date.now()): string[] {
  const dir = join(spool, STAGING);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((name) => {
    try {
      if (olderThanMs && now - lstatSync(join(dir, name)).mtimeMs < olderThanMs) return false;
      rmSync(join(dir, name), { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  });
}

// The real path of an open file or folder.
function whereIs(fd: number): string {
  return readlinkSync(`/proc/self/fd/${fd}`);
}

function code(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? '';
}

// `path`'s parts under `root`, or null when it leaves it.
function partsOf(root: string, path: string): string[] | null {
  const full = resolve(root, path);
  if (full === root) return [];
  return full.startsWith(root + sep) ? relative(root, full).split(sep) : null;
}

// A spool folder: its real path, and the files and folders in it reached only through handles checked against it.
export class Spool {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  // Whether `path` names something inside the folder (by its name alone).
  holds(path: string): boolean {
    return partsOf(this.root, path) !== null;
  }

  private real(): string {
    return realpathSync(this.root);
  }

  private within(fd: number, real: string): boolean {
    const at = whereIs(fd);
    return at === real || at.startsWith(real + sep);
  }

  // A regular file's bytes, read through the one handle opened for it, or null when it is not a file inside the folder.
  read(path: string): Uint8Array | null {
    if (!partsOf(this.root, path)?.length) return null;
    let fd: number;
    try {
      fd = openSync(resolve(this.root, path), O_RDONLY | O_NONBLOCK); // a FIFO never blocks the service
    } catch {
      return null;
    }
    try {
      if (!fstatSync(fd).isFile() || !this.within(fd, this.real())) return null;
      return readFileSync(fd);
    } catch {
      return null;
    } finally {
      closeSync(fd);
    }
  }

  // The folder `path` (made when `make`), opened one part at a time, each part's handle checked to be inside; null
  // when it is not a folder inside.
  private folder(path: string, make: boolean): number | null {
    const parts = partsOf(this.root, path);
    if (!parts) return null;
    const real = this.real();
    let fd = openSync(real, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    for (const part of parts) {
      const next = `/proc/self/fd/${fd}/${part}`;
      let child: number;
      try {
        if (make) mkdirSync(next); // mkdir never follows a link
      } catch (error) {
        if (code(error) !== 'EEXIST') {
          closeSync(fd);
          return null;
        }
      }
      try {
        child = openSync(next, O_RDONLY | O_DIRECTORY);
      } catch {
        closeSync(fd);
        return null;
      }
      closeSync(fd);
      fd = child;
      if (!this.within(fd, real)) {
        closeSync(fd);
        return null;
      }
    }
    return fd;
  }

  // Writes `bytes` as file `name` in `folder` (made when missing); its path relative to the folder's root, or null when
  // that is not inside it.
  write(folder: string, name: string, bytes: Uint8Array): string | null {
    const dir = this.folder(folder, true);
    if (dir === null) return null;
    const at = `/proc/self/fd/${dir}/${basename(name)}`;
    let fd: number;
    try {
      try {
        fd = openSync(at, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644);
      } catch (error) {
        if (code(error) !== 'EEXIST') return null;
        fd = openSync(at, O_WRONLY | O_NOFOLLOW | O_NONBLOCK); // one there already: written over, never through a link
      }
    } catch {
      return null;
    } finally {
      closeSync(dir);
    }
    try {
      if (!fstatSync(fd).isFile()) return null;
      ftruncateSync(fd);
      writeFileSync(fd, bytes);
      fchmodSync(fd, 0o644);
      return relative(this.real(), whereIs(fd));
    } finally {
      closeSync(fd);
    }
  }
}
