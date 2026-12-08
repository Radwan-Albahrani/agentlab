// Root's file access inside agent-controlled folders, never following the agent's symlinks or opening FIFOs: each
// folder is opened O_NOFOLLOW and everything below it is reached through /proc/self/fd/<fd>/<name> (openat's
// equivalent). @agentlab/platform/files' safe module (the host's) takes this over once it lands.
import { writeFileAtomic } from '@agentlab/platform/files';
import { SafeFolder } from '@agentlab/platform/files/safe';
import {
  closeSync,
  constants,
  fchownSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { AGENT_UID, Failed, warn } from '../../../utils/util.ts';

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export class AgentFolder {
  private readonly fd: number;

  constructor(base: string, rel: string, create = false, uid = AGENT_UID) {
    this.fd = openSync(base, DIR_FLAGS);
    try {
      for (const part of rel.split('/').filter(Boolean)) {
        if (part === '.' || part === '..') throw new Error(`bad path part '${part}'`);
        let next: number;
        try {
          next = openSync(this.at(part), DIR_FLAGS);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) throw error;
          mkdirSync(this.at(part), 0o755);
          next = openSync(this.at(part), DIR_FLAGS);
          fchownSync(next, uid, uid);
        }
        closeSync(this.fd);
        this.fd = next;
      }
    } catch (error) {
      closeSync(this.fd);
      throw error;
    }
  }

  private at(name: string): string {
    if (!name || name.includes('/')) throw new Error(`bad file name '${name}'`);
    return `/proc/self/fd/${this.fd}/${name}`;
  }

  close(): void {
    closeSync(this.fd);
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

  // Contents of a regular file, else null.
  read(name: string, limit = 65536): string | null {
    let fd: number;
    try {
      fd = openSync(this.at(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return null;
    }
    try {
      if (!fstatSync(fd).isFile()) return null;
      const buf = Buffer.alloc(limit);
      let got = 0;
      while (got < limit) {
        const n = readSync(fd, buf, got, limit - got, null);
        if (n <= 0) break;
        got += n;
      }
      return buf.subarray(0, got).toString('utf8');
    } finally {
      closeSync(fd);
    }
  }

  // Agent-written: callers check the shape.
  readJson(name: string): unknown {
    const text = this.read(name);
    if (!text) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return null;
    }
  }

  write(name: string, text: string, uid = AGENT_UID, mode = 0o644): void {
    writeFileAtomic(this.at(name), text, { mode, owner: { uid, gid: uid } });
  }

  writeJson(name: string, data: unknown, uid = AGENT_UID, mode = 0o644): void {
    this.write(name, JSON.stringify(data), uid, mode);
  }

  remove(name: string): void {
    try {
      unlinkSync(this.at(name));
    } catch {
      // gone already, a folder, or not ours to remove
    }
  }
}

// A part of an agent's files is a link or a file where agentctl needs a folder: that agent's step is skipped, not apply.
export class NotAFolder extends Failed {}

// `rel` below `base`, made where missing (each new part the agent's); a link or a file in the way throws NotAFolder.
export function agentDir(base: string, rel: string, create = true, uid = AGENT_UID): SafeFolder {
  try {
    return new SafeFolder(base, rel, { create, uid });
  } catch (error) {
    throw notAFolder(base, rel, error);
  }
}

// A step on one agent's files that met a link or a file where a folder belongs: warned, and apply goes on.
export function refused<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (error) {
    if (!(error instanceof NotAFolder)) throw error;
    warn(error.message);
    return undefined;
  }
}

// ENOTDIR (O_NOFOLLOW on a link, or a file) as NotAFolder naming the part in the way; other errors as they are.
export function notAFolder(base: string, rel: string, error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== 'ENOTDIR' && code !== 'ELOOP') return error;
  const want = join(base, rel);
  let path = base;
  for (const part of ['', ...rel.split('/').filter(Boolean)]) {
    path = join(path, part);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) {
      const what = st.isSymbolicLink() ? 'a symlink' : 'a file, not a folder';
      return new NotAFolder(
        `${path} is ${what}, so agentctl won't make or change ${want} through it (root never follows links in an ` +
          `agent's files): remove or rename ${path}, then run agentctl apply again`,
      );
    }
  }
  return new NotAFolder(`${want} changed while agentctl walked it (a part became a link or a file); run apply again`);
}

// The folder `rel` inside an agent's `home`, for the length of `fn`.
export function withAgentFolder<T>(home: string, rel: string, create: boolean, fn: (f: AgentFolder) => T): T {
  const f = new AgentFolder(home, rel, create);
  try {
    return fn(f);
  } finally {
    f.close();
  }
}
