// File helpers the targets share: lenient reads (a missing or broken file is its default), whole-file writes, kept
// versions. `Files` is the service; the plain functions below it are what the code that is not on Effect yet calls.
import { writeFileAtomicEffect } from '@agentlab/platform/files';
import { copyFile, failed, mkdir, rm } from '@agentlab/platform/files/fs';
import { edge } from '@agentlab/platform/io/edge';
import type { FsError } from '@agentlab/platform/io/errors';
import { asRecord, pyDumps } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { closeSync, openSync, readdirSync, readFileSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Refusal } from './answer.ts';

export type Json = Record<string, unknown>;

export interface FilesApi {
  readJson<T>(path: string, fallback: T): Effect.Effect<T>;
  // an object from a JSON file: anything else (missing, broken, a list) reads as {}
  readObject(path: string): Effect.Effect<Json>;
  // the last `limit` lines that parse, newest first
  readJsonl(path: string, limit: number): Effect.Effect<Json[]>;
  // whole or not at all, 0644, in the format the Python hub wrote (json.dumps, indent 1; null: on one line)
  writeJson(path: string, data: unknown, indent?: number | null): Effect.Effect<void, FsError>;
  // overwrites the same inode, so containers that bind-mount the file see the change (and its owner and mode stay)
  writeInPlace(path: string, text: string): Effect.Effect<void, FsError>;
  // kept versions in `folder`, newest first (names are timestamps)
  versions(folder: string): Effect.Effect<string[]>;
  keepVersion(path: string, folder: string, keep: number): Effect.Effect<void, FsError>;
  readVersion(folder: string, version: string): Effect.Effect<string, Refusal | FsError>;
  isFile(path: string): Effect.Effect<boolean>;
  // the tools' own files whole, keeping the mode a file already has; mode: 0o600 for anything private (it is that from
  // the file's creation); the folder is made when missing
  writeText(path: string, text: string, mode?: number): Effect.Effect<void, FsError>;
}

function stampNow(at = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
}

const versionsOf = (folder: string): string[] => {
  try {
    return readdirSync(folder).sort().toReversed();
  } catch {
    return [];
  }
};

const fileThere = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const modeOf = (path: string): number | undefined => {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
};

export class Files extends Context.Service<Files, FilesApi>()('agentlab/Files') {
  static make(): FilesApi {
    const readJson = <T>(path: string, fallback: T): Effect.Effect<T> =>
      Effect.sync(() => {
        try {
          return JSON.parse(readFileSync(path, 'utf8')) as T;
        } catch {
          return fallback;
        }
      });
    return {
      readJson,
      readObject: (path) => Effect.map(readJson<unknown>(path, {}), asRecord),
      readJsonl: (path, limit) =>
        Effect.sync(() => {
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
        }),
      writeJson: (path, data, indent = 1) =>
        writeFileAtomicEffect(path, pyDumps(data, indent === null ? {} : { indent })),
      writeInPlace: (path, text) =>
        Effect.try({
          try: () => {
            const fd = openSync(path, 'w');
            try {
              writeSync(fd, text);
            } finally {
              closeSync(fd);
            }
          },
          catch: failed('write', path),
        }),
      versions: (folder) => Effect.sync(() => versionsOf(folder)),
      keepVersion: (path, folder, keep) =>
        Effect.gen(function* keeping() {
          if (!fileThere(path)) return;
          yield* mkdir(folder, { recursive: true });
          yield* copyFile(path, join(folder, stampNow()));
          for (const old of versionsOf(folder).slice(keep)) yield* rm(join(folder, old));
        }),
      readVersion: (folder, version) =>
        Effect.gen(function* reading() {
          if (!versionsOf(folder).includes(version)) return yield* Effect.fail(new Refusal('That version is gone.'));
          return yield* Effect.try({
            try: () => readFileSync(join(folder, version), 'utf8'),
            catch: failed('read', join(folder, version)),
          });
        }),
      isFile: (path) => Effect.sync(() => fileThere(path)),
      writeText: (path, text, mode) =>
        Effect.gen(function* writing() {
          yield* mkdir(dirname(path), { recursive: true });
          const kept = mode ?? modeOf(path);
          yield* writeFileAtomicEffect(path, text, kept === undefined ? {} : { mode: kept });
        }),
    };
  }

  static layer: Layer.Layer<Files> = Layer.sync(Files, () => Files.make());
}

const files = Files.make();

export const readJson = <T>(path: string, fallback: T): T => Effect.runSync(files.readJson(path, fallback));
export const readObject = (path: string): Json => Effect.runSync(files.readObject(path));
export const readJsonl = (path: string, limit: number): Json[] => Effect.runSync(files.readJsonl(path, limit));
export const writeJson = (path: string, data: unknown, indent: number | null = 1): void => {
  edge.sync(files.writeJson(path, data, indent));
};
export const writeInPlace = (path: string, text: string): void => {
  edge.sync(files.writeInPlace(path, text));
};
export const versions = (folder: string): string[] => Effect.runSync(files.versions(folder));
export const keepVersion = (path: string, folder: string, keep: number): void => {
  edge.sync(files.keepVersion(path, folder, keep));
};
export const isFile = (path: string): boolean => Effect.runSync(files.isFile(path));
export const writeText = (path: string, text: string, mode?: number): void => {
  edge.sync(files.writeText(path, text, mode));
};

// The Refusal when the version is gone, the error that cut the read short otherwise.
export const readVersion = (folder: string, version: string): string =>
  Effect.runSync(
    Effect.mapError(files.readVersion(folder, version), (error) => (error instanceof Refusal ? error : error.cause)),
  );
