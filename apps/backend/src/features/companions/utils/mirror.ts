// settings.json, the copy of the companion's settings the hub and the host read (and, until they send their changes
// to the companion, write).
import { dumps } from '@agentlab/platform/companion/settings-rule';
import { writeFileAtomic } from '@agentlab/platform/files';
import { isRecord } from '@agentlab/platform/utils/json';
import { fileText, statOf } from '@/core/files.ts';

export interface Seen {
  mtimeMs: number;
  text: string;
}

export function mtimeOf(path: string): number | null {
  try {
    return statOf(path).mtimeMs;
  } catch {
    return null;
  }
}

// The file as it is now, and its values; null when it is missing or no JSON object.
export function readMirror(path: string): [Seen, Record<string, unknown>] | null {
  try {
    const mtimeMs = statOf(path).mtimeMs;
    const text = fileText(path);
    const values = JSON.parse(text) as unknown;
    return isRecord(values) ? [{ mtimeMs, text }, values] : null;
  } catch {
    return null;
  }
}

export function writeMirror(path: string, values: Record<string, unknown>): Seen {
  const text = dumps(values);
  writeFileAtomic(path, text);
  return { mtimeMs: mtimeOf(path) ?? 0, text };
}

export interface FileChange {
  changes: Record<string, unknown>; // the values `file` holds that differ from `stored`
  removed: string[]; // the keys `stored` has and `file` no longer holds
}

export function changedIn(file: Record<string, unknown>, stored: Record<string, unknown>): FileChange {
  return {
    changes: Object.fromEntries(
      Object.entries(file).filter(([k, v]) => !(k in stored) || JSON.stringify(stored[k]) !== JSON.stringify(v)),
    ),
    removed: Object.keys(stored).filter((k) => !(k in file)),
  };
}
