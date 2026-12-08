// File helpers the targets share: lenient reads (a missing or broken file is its default), whole-file writes, kept versions.
import { writeFileAtomic } from '@agentlab/platform/files';
import {
  copyFileSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
  closeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { asRecord, pyDumps } from '@agentlab/platform/utils/json';
import { Refusal } from './answer.ts';

export type Json = Record<string, unknown>;

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

// An object from a JSON file: anything else (missing, broken, a list) reads as {}.
export function readObject(path: string): Json {
  return asRecord(readJson(path, {}));
}

// The last `limit` lines that parse, newest first.
export function readJsonl(path: string, limit: number): Json[] {
  let lines: string[];
  try {
    lines = readFileSync(path, 'utf8').split('\n');
  } catch {
    return [];
  }
  if (lines.at(-1) === '') lines.pop();
  const out: Json[] = [];
  for (const line of lines.slice(-limit)) {
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) out.push(value as Json);
    } catch {
      // a line being written, or a broken one: skipped
    }
  }
  return out.toReversed();
}

// Whole or not at all, 0644, in the format the Python hub wrote (json.dumps, indent 1; null: on one line).
export function writeJson(path: string, data: unknown, indent: number | null = 1): void {
  writeFileAtomic(path, pyDumps(data, indent === null ? {} : { indent }));
}

// Overwrites the same inode, so containers that bind-mount the file see the change (and its owner and mode stay).
export function writeInPlace(path: string, text: string): void {
  const fd = openSync(path, 'w');
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

// Kept versions in `folder`, newest first (names are timestamps).
export function versions(folder: string): string[] {
  try {
    return readdirSync(folder).sort().toReversed();
  } catch {
    return [];
  }
}

function stampNow(at = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
}

export function keepVersion(path: string, folder: string, keep: number): void {
  try {
    if (!statSync(path).isFile()) return;
  } catch {
    return;
  }
  mkdirSync(folder, { recursive: true });
  copyFileSync(path, join(folder, stampNow()));
  for (const old of versions(folder).slice(keep)) rmSync(join(folder, old));
}

export function readVersion(folder: string, version: string): string {
  if (!versions(folder).includes(version)) throw new Refusal('That version is gone.');
  return readFileSync(join(folder, version), 'utf8');
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// Writing the tools' own files whole, keeping the mode a file already has. mode: 0o600 for anything private (it is that
// from the file's creation); without one, a file that is there keeps its own mode (a tool's 0600 config holding tokens
// stays private). The folder is made when missing.
export function writeText(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const kept = mode ?? existingMode(path);
  writeFileAtomic(path, text, kept === undefined ? {} : { mode: kept });
}

function existingMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}
