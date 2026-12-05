// Root's file access inside agent-controlled folders, never following the agent's symlinks or opening FIFOs: each
// folder is opened O_NOFOLLOW and everything below it is reached through /proc/self/fd/<fd>/<name> (openat's
// equivalent). @agentlab/files' safe module (the host's) takes this over once it lands.
import { writeFileAtomic } from '@agentlab/files';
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
import { AGENT_UID } from './util.ts';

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

// The folder `rel` inside an agent's `home`, for the length of `fn`.
export function withAgentFolder<T>(home: string, rel: string, create: boolean, fn: (f: AgentFolder) => T): T {
  const f = new AgentFolder(home, rel, create);
  try {
    return fn(f);
  } finally {
    f.close();
  }
}
