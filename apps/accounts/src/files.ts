// Reading the tools' own files (which may be missing or broken) and writing ours whole, through @agentlab/platform/files.
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';

export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

// The JSON in path; undefined when it is missing or unreadable (callers check its shape).
export function readJsonLoose(path: string): unknown {
  const text = readText(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// mode: 0o600 for anything private (it is that from the file's creation); without one, a file that is there keeps its
// own mode (a tool's 0600 config holding tokens stays private). The folder is made when missing.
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

export function str(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}
