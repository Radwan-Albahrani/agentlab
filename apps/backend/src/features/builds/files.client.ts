// The builds' bytes on disk, streamed both ways: hashed while read, and written to a part file that gets its name only
// once every byte is there and matches. A cut transfer leaves nothing.
import { createHash } from 'node:crypto';
import { constants, createWriteStream, existsSync, statfsSync, type ReadStream } from 'node:fs';
import { chmod, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { levelOf } from '@agentlab/core/storage';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { BuildsFailed } from './errors.ts';

export interface Digest {
  size: number;
  sha256: string;
}

export interface Expected extends Digest {
  signal?: AbortSignal | undefined;
  moved?: (bytes: number) => void; // the bytes taken so far
}

export class BuildsFilesClient extends Context.Service<
  BuildsFilesClient,
  {
    // a regular, non-empty file, not a symlink: its size and hash
    readonly digest: (path: string) => Effect.Effect<Digest, BuildsFailed>;
    readonly reader: (path: string) => Effect.Effect<ReadStream, BuildsFailed>;
    // `from` into the new file `part`: removed again unless it is exactly the size and hash expected
    readonly receive: (from: Readable, part: string, expected: Expected) => Effect.Effect<void, BuildsFailed>;
    readonly move: (from: string, to: string) => Effect.Effect<void, BuildsFailed>;
    readonly remove: (path: string) => Effect.Effect<void>;
    readonly has: (path: string) => Effect.Effect<boolean>;
    readonly isDir: (path: string) => Effect.Effect<boolean>;
    // the folder (made, its owner's alone) and the names in it
    readonly folder: (dir: string) => Effect.Effect<string[], BuildsFailed>;
    // whether the disk under `dir` is at the block level, or would not hold `bytes` more
    readonly full: (dir: string, bytes: number) => Effect.Effect<boolean>;
    readonly path: (dir: string, name: string) => string;
  }
>()('agentlab/builds/BuildsFilesClient', {
  make: Effect.sync(() => {
    const failed = (error: unknown) => new BuildsFailed({ message: errorText(error) });
    const tried = <A>(work: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({ try: work, catch: failed });
    const regular = (path: string) => open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    return {
      digest: (path) =>
        Effect.tryPromise({
          try: async (signal) => {
            const file = await regular(path);
            try {
              if (!(await file.stat()).isFile()) throw new Error(`${path} is not a file`);
              const hash = createHash('sha256');
              let size = 0;
              for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
                hash.update(chunk as Buffer);
                size += (chunk as Buffer).length;
              }
              return { size, sha256: hash.digest('hex') };
            } finally {
              await file.close().catch(() => undefined);
            }
          },
          catch: (error) =>
            (error as NodeJS.ErrnoException).code === 'ELOOP'
              ? new BuildsFailed({ message: `${path} is a symlink: give the file itself` })
              : (error as NodeJS.ErrnoException).code === 'ENOENT'
                ? new BuildsFailed({ message: `${path} is not there` })
                : failed(error),
        }).pipe(
          Effect.filterOrFail(
            (d) => d.size > 0,
            () => new BuildsFailed({ message: `${path} is empty` }),
          ),
        ),
      // opened before it is handed out, so a missing file fails here and not as a stray stream error
      reader: (path) => tried(async () => (await open(path, 'r')).createReadStream()),
      receive: (from, part, expected) =>
        tried(async (signal) => {
          const hash = createHash('sha256');
          let size = 0;
          const counted = new Transform({
            transform(chunk: Buffer, _encoding, done) {
              size += chunk.length;
              expected.moved?.(size);
              if (size > expected.size) done(new Error('more bytes than the file has'));
              else {
                hash.update(chunk);
                done(null, chunk);
              }
            },
          });
          try {
            const to = createWriteStream(part, { flags: 'wx' });
            const stop = expected.signal ? AbortSignal.any([signal, expected.signal]) : signal;
            await pipeline(from, counted, to, { signal: stop });
            if (size !== expected.size) throw new Error('the transfer was cut off');
            if (hash.digest('hex') !== expected.sha256) throw new Error('the file arrived changed');
          } catch (error) {
            await rm(part, { force: true });
            throw error;
          }
        }),
      move: (from, to) => tried(() => rename(from, to)),
      remove: (path) => Effect.promise(() => rm(path, { force: true })),
      has: (path) => Effect.sync(() => existsSync(path)),
      isDir: (path) =>
        Effect.promise(() =>
          stat(path).then(
            (s) => s.isDirectory(),
            () => false,
          ),
        ),
      folder: (dir) =>
        tried(async () => {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          await chmod(dir, 0o700).catch(() => undefined);
          return readdir(dir);
        }),
      full: (dir, bytes) =>
        Effect.sync(() => {
          const s = statfsSync(dir);
          const free = s.bavail * s.bsize;
          return bytes >= free || levelOf((s.blocks - s.bavail) * s.bsize, s.blocks * s.bsize) === 'block';
        }),
      path: join,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
