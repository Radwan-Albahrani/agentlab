// Root's file access inside folders an agent controls, never following its symlinks or opening its FIFOs: each path part
// is opened O_NOFOLLOW relative to the folder before it, through /proc/self/fd/<dir fd> (the openat equivalent), so an
// agent swapping a folder for a link mid-way can't send root's read or write to a host file.
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export const AGENT_UID = 1000;

export interface SafeWrite {
  uid?: number; // owner (and group) of the file; default the agent's
  mode?: number; // default 0o644
}

// `from` renamed over `to` in one step (same filesystem): a hard link swapped in, a file put in place.
export function replaceFile(from: string, to: string): void {
  renameSync(from, to);
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

export class SafeFolder implements Disposable {
  private fd: number;

  // `rel` below `base`, each part a real folder (created, owned by `uid`, when `create`); '.' and '..' are refused.
  constructor(base: string, rel: string, opts: { create?: boolean; uid?: number } = {}) {
    this.fd = openSync(base, DIR_FLAGS);
    try {
      for (const part of rel.split('/').filter(Boolean)) {
        if (part === '.' || part === '..') throw new Error(`bad path part '${part}'`);
        let next: number;
        try {
          next = openSync(this.at(part), DIR_FLAGS);
        } catch (error) {
          if (code(error) !== 'ENOENT' || !opts.create) throw error;
          mkdirSync(this.at(part), 0o755);
          next = openSync(this.at(part), DIR_FLAGS);
          fchownSync(next, opts.uid ?? AGENT_UID, opts.uid ?? AGENT_UID);
        }
        closeSync(this.fd);
        this.fd = next;
      }
    } catch (error) {
      closeSync(this.fd);
      throw error;
    }
  }

  // A name in this folder as a path the kernel resolves from the open folder, not from its (changeable) path.
  private at(name: string): string {
    if (!name || name.includes('/') || name === '.' || name === '..') throw new Error(`bad file name '${name}'`);
    return `/proc/self/fd/${this.fd}/${name}`;
  }

  // The open folder itself as a path, for a command root runs in it (its cwd): the kernel resolves it from the fd.
  get proc(): string {
    return `/proc/${process.pid}/fd/${this.fd}`;
  }

  close(): void {
    if (this.fd >= 0) closeSync(this.fd);
    this.fd = -1;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  names(suffix = ''): string[] {
    return readdirSync(`/proc/self/fd/${this.fd}`)
      .filter((n) => n.endsWith(suffix))
      .sort();
  }

  isFile(name: string): boolean {
    try {
      return lstatSync(this.at(name)).isFile();
    } catch {
      return false;
    }
  }

  // Seconds since the epoch of the entry itself (a link's own), 0 when it is missing.
  mtime(name: string): number {
    try {
      return lstatSync(this.at(name)).mtimeMs / 1000;
    } catch {
      return 0;
    }
  }

  exists(name: string): boolean {
    try {
      lstatSync(this.at(name));
      return true;
    } catch {
      return false;
    }
  }

  // The first `limit` bytes of a regular file; undefined for a link, a FIFO, a folder or nothing.
  readBytes(name: string, limit = 65536): Uint8Array | undefined {
    let fd: number;
    try {
      fd = openSync(this.at(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return undefined;
    }
    try {
      if (!fstatSync(fd).isFile()) return undefined;
      const buf = new Uint8Array(limit);
      let got = 0;
      while (got < limit) {
        const n = readSync(fd, buf, got, limit - got, null);
        if (n === 0) break;
        got += n;
      }
      return buf.subarray(0, got);
    } finally {
      closeSync(fd);
    }
  }

  read(name: string, limit = 65536): string | undefined {
    const bytes = this.readBytes(name, limit);
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  }

  // Agent-written JSON: undefined when missing or not JSON; callers check the shape.
  readJson(name: string): unknown {
    const text = this.read(name);
    if (!text) return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  }

  // Whole or not at all: a new file beside it (never a planted one), owned and moded before it is renamed over.
  write(name: string, data: string | Uint8Array, opts: SafeWrite = {}): void {
    const tmp = `.${name}.${process.pid}.tmp`;
    const mode = opts.mode ?? 0o644;
    const uid = opts.uid ?? AGENT_UID;
    this.remove(tmp);
    const fd = openSync(
      this.at(tmp),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      mode,
    );
    try {
      writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data);
      fchownSync(fd, uid, uid);
      fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(this.at(tmp), this.at(name));
  }

  writeJson(name: string, value: unknown, opts: SafeWrite = {}): void {
    this.write(name, JSON.stringify(value), opts);
  }

  // Gone if it was there; a folder, or one root may not remove, is left as it is.
  remove(name: string): void {
    try {
      unlinkSync(this.at(name));
    } catch (error) {
      if (!['ENOENT', 'EISDIR', 'EPERM', 'EACCES'].includes(code(error) ?? '')) throw error;
    }
  }
}
