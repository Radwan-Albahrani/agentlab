// The files on disk: people's uploads (images and PDFs, known by their bytes) kept under <data>/docket/files, and the
// images of issues imported from Linear, which only load with the board's Linear key: kept in a size-capped cache.
import { readJson, writeFileAtomic, writeJsonAtomic } from '@agentlab/platform/files';
import { FileType } from '@agentlab/core/docket';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export const CACHE_MAX = 256 * 1024 * 1024; // bytes of Linear files kept; the oldest go first

const Upload = z.object({
  board: z.string(),
  type: FileType,
  name: z.string(),
  size: z.number(),
  at: z.number(),
  by: z.string(),
  linear: z.string(), // the address Linear serves it at ('' : not sent to Linear)
});
export type Upload = z.infer<typeof Upload>;

const Cached = z.object({
  url: z.string(),
  type: z.string(), // as served: a FileType, or application/octet-stream for anything else
  name: z.string(),
  size: z.number(),
  at: z.number(),
  board: z.string(), // uploaded to this board ('' : fetched from Linear)
  upload: z.string(), // its bytes are this upload's (never evicted); '' : the cache's own copy
});
export type Cached = z.infer<typeof Cached>;

function readMeta<S extends z.ZodType>(path: string, schema: S): z.output<S> | undefined {
  try {
    return readJson(path, schema);
  } catch {
    return undefined;
  }
}

function bytesAt(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

export function attachmentPath(id: string): string {
  return `/api/docket/attachment?id=${id}`;
}

// The uploads folder and the Linear cache inside it.
export class FileStore {
  readonly dir: string;
  private readonly cacheMax: number;

  constructor(dir: string, cacheMax = CACHE_MAX) {
    this.dir = dir;
    this.cacheMax = cacheMax;
  }

  private cacheDir(): string {
    return join(this.dir, 'linear');
  }

  private cacheName(url: string): string {
    return createHash('sha256').update(url).digest('hex');
  }

  upload(id: string): { meta: Upload; bytes: Buffer } | undefined {
    if (!/^[a-f0-9]{32}$/.test(id)) return undefined;
    const meta = readMeta(join(this.dir, `${id}.json`), Upload);
    const bytes = meta && bytesAt(join(this.dir, id));
    return meta && bytes ? { meta, bytes } : undefined;
  }

  saveUpload(id: string, meta: Upload, bytes: Uint8Array): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(join(this.dir, id), bytes, { mode: 0o600 });
    writeJsonAtomic(join(this.dir, `${id}.json`), meta, { mode: 0o600 });
  }

  cached(url: string): Cached | undefined {
    return readMeta(join(this.cacheDir(), `${this.cacheName(url)}.json`), Cached);
  }

  cachedBytes(meta: Cached): Buffer | undefined {
    if (meta.upload) return this.upload(meta.upload)?.bytes;
    return bytesAt(join(this.cacheDir(), this.cacheName(meta.url)));
  }

  saveCached(meta: Cached, bytes?: Uint8Array): void {
    mkdirSync(this.cacheDir(), { recursive: true, mode: 0o700 });
    const name = this.cacheName(meta.url);
    if (bytes) writeFileAtomic(join(this.cacheDir(), name), bytes, { mode: 0o600 });
    writeJsonAtomic(join(this.cacheDir(), `${name}.json`), meta, { mode: 0o600 });
    if (bytes) this.evict();
  }

  // A deleted board's uploads and the Linear copies it fetched, off the disk; how many files went.
  forgetBoard(board: string): number {
    let gone = 0;
    const drop = (dir: string, name: string) => {
      rmSync(join(dir, name), { force: true });
      rmSync(join(dir, `${name}.json`), { force: true });
      gone++;
    };
    const names = (dir: string) => {
      try {
        return readdirSync(dir).filter((n) => n.endsWith('.json'));
      } catch {
        return [];
      }
    };
    for (const n of names(this.dir)) {
      if (readMeta(join(this.dir, n), Upload)?.board === board) drop(this.dir, n.slice(0, -'.json'.length));
    }
    const cache = this.cacheDir();
    for (const n of names(cache)) {
      if (readMeta(join(cache, n), Cached)?.board === board) drop(cache, n.slice(0, -'.json'.length));
    }
    return gone;
  }

  // The cache's own copies, oldest first, until they fit its cap; uploads stay.
  private evict(): void {
    const dir = this.cacheDir();
    const kept = readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .map((n) => readMeta(join(dir, n), Cached))
      .filter((m): m is Cached => m !== undefined && !m.upload)
      .sort((a, b) => a.at - b.at);
    let total = kept.reduce((sum, m) => sum + m.size, 0);
    for (const m of kept) {
      if (total <= this.cacheMax) break;
      const name = this.cacheName(m.url);
      rmSync(join(dir, name), { force: true });
      rmSync(join(dir, `${name}.json`), { force: true });
      total -= m.size;
    }
  }
}
