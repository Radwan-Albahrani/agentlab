// Files written whole or not at all: a temporary file beside the target, flushed, then renamed over it. A secret's
// temporary file is 0600 from its creation, so its value is never readable by anyone else, even for a moment.
import {
  closeSync,
  fchownSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { z } from 'zod';

export interface WriteOptions {
  mode?: number; // default 0o644
  owner?: { uid: number; gid: number }; // set before the rename, so the file never appears with the wrong owner
}

export function writeFileAtomic(path: string, data: string | Uint8Array, opts: WriteOptions = {}): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', opts.mode ?? 0o644);
  try {
    try {
      writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data);
      // on the open file, not its name: in a folder someone else writes, the name could be a link by now
      if (opts.owner) fchownSync(fd, opts.owner.uid, opts.owner.gid);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// A symlink at `path` to `target`, swapped in whole: whoever opens `path` gets the old target or the new, never none.
export function replaceLink(target: string, path: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  symlinkSync(target, tmp);
  try {
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function writeJsonAtomic(path: string, value: unknown, opts: WriteOptions = {}): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, opts);
}

// A secret file: 0600 (or the mode given), the value with one trailing newline.
export function writeSecret(path: string, value: string, opts: WriteOptions = {}): void {
  writeFileAtomic(path, `${value.trim()}\n`, { ...opts, mode: opts.mode ?? 0o600 });
}

// A JSON file checked against its schema; undefined when it is missing. A file that doesn't fit is an error.
export function readJson<S extends z.ZodType>(path: string, schema: S): z.output<S> | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return schema.parse(JSON.parse(text));
}
