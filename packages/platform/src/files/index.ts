// Files written whole or not at all: a temporary file beside the target, flushed, then renamed over it. A secret's
// temporary file is 0600 from its creation, so its value is never readable by anyone else, even for a moment.
import {
  appendFileSync,
  closeSync,
  fchownSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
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

const LOCK_STALE_MS = 10_000;

// Runs `fn` while holding `path`'s lock file, so the processes that append to or trim one log never overlap.
function withLock<T>(path: string, fn: () => T): T {
  const lock = `${path}.lock`;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        // a holder that died leaves its lock behind
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
      } catch {
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

// One line added to a log; every writer of that log goes through here so a trim never drops it.
export function appendLine(path: string, line: string): void {
  withLock(path, () => {
    appendFileSync(path, `${line}\n`);
  });
}

// The log cut to its last `keep` lines once it holds more than `above`; lines appended meanwhile wait for the lock.
export function trimLines(path: string, keep: number, above: number): void {
  withLock(path, () => {
    let lines: string[];
    try {
      lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    } catch {
      return;
    }
    if (lines.length > above) writeFileAtomic(path, `${lines.slice(-keep).join('\n')}\n`);
  });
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

// A file another program writes (it may be missing or unreadable): its text, else undefined.
export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

// The JSON in a file another program writes; undefined when it is missing or broken (callers check its shape).
export function readJsonLoose(path: string): unknown {
  const text = readText(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
