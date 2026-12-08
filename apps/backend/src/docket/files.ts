// Files on boards: people's uploads (images and PDFs, known by their bytes) kept under <data>/docket/files, and the
// images of issues imported from Linear, which only load with the board's Linear key: fetched here from Linear's upload
// host alone and kept in a size-capped cache. Each is served only to whoever can read a board that shows it.
import { readJson, writeFileAtomic, writeJsonAtomic } from '@agentlab/platform/files';
import { FileType, UPLOAD_MAX, linearUpload, type Uploaded } from '@agentlab/core/docket';
import { and, eq, sql } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { boardFor, boardsOf, issueLevel, type PersonWho } from './access.ts';
import { DocketError, type Ctx } from '../entry/docket/ctx.ts';
import { comments, issues, links } from './db/schema.ts';
import { addLink, issueFor } from '../features/issues/index.ts';
import { keyOf, type LinearDeps } from '../features/linear-sync/index.ts';

export const LINEAR_FILE_MAX = 25 * 1024 * 1024; // bytes of one Linear file Docket shows
export const CACHE_MAX = 256 * 1024 * 1024; // bytes of Linear files kept; the oldest go first
const REDIRECTS = 3;
const FETCH_MS = 30_000;

const EXT: Record<FileType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
};

function ascii(bytes: Uint8Array, at: number, text: string): boolean {
  for (let n = 0; n < text.length; n++) if (bytes[at + n] !== text.charCodeAt(n)) return false;
  return true;
}

// What the bytes are, from their signature; undefined for anything else (SVG and HTML among them).
export function sniff(bytes: Uint8Array): FileType | undefined {
  if (bytes[0] === 0x89 && ascii(bytes, 1, 'PNG\r\n\u001A\n')) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a')) return 'image/gif';
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return 'image/webp';
  if (ascii(bytes, 4, 'ftyp')) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'image/heic';
  }
  if (ascii(bytes, 0, '%PDF-')) return 'application/pdf';
  return undefined;
}

// A name safe to show and to put in a header and in Markdown: no folders, control characters or brackets, and the
// extension its bytes have.
export function safeName(raw: string, type: FileType): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const clean = base
    .replace(/[\p{Cc}"<>[\]\\`]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const stem = clean
    .replace(/\.[^.]*$/, '')
    .slice(0, 100)
    .trim();
  return `${stem || (type === 'application/pdf' ? 'document' : 'image')}.${EXT[type]}`;
}

const Upload = z.object({
  board: z.string(),
  type: FileType,
  name: z.string(),
  size: z.number(),
  at: z.number(),
  by: z.string(),
  linear: z.string(), // the address Linear serves it at ('' : not sent to Linear)
});
type Upload = z.infer<typeof Upload>;

const Cached = z.object({
  url: z.string(),
  type: z.string(), // as served: a FileType, or application/octet-stream for anything else
  name: z.string(),
  size: z.number(),
  at: z.number(),
  board: z.string(), // uploaded to this board ('' : fetched from Linear)
  upload: z.string(), // its bytes are this upload's (never evicted); '' : the cache's own copy
});
type Cached = z.infer<typeof Cached>;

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

// Whether the board's issues, comments or links hold `needle` (a file's address).
export function boardShows(ctx: Ctx, board: string, needle: string): boolean {
  const inIssue = ctx.db
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.board, board), sql`instr(${issues.body}, ${needle}) > 0`))
    .get();
  if (inIssue) return true;
  const inComment = ctx.db
    .select({ id: comments.id })
    .from(comments)
    .innerJoin(issues, eq(comments.issue, issues.id))
    .where(and(eq(issues.board, board), eq(comments.deleted, false), sql`instr(${comments.body}, ${needle}) > 0`))
    .get();
  if (inComment) return true;
  const inLinks = ctx.db
    .select({ id: links.id })
    .from(links)
    .innerJoin(issues, eq(links.issue, issues.id))
    .where(and(eq(issues.board, board), eq(links.url, needle)))
    .get();
  return inLinks !== undefined;
}

export interface Served {
  bytes: Uint8Array;
  type: string;
  name: string;
  inline: boolean; // an image or a PDF; anything else is a download
}

// The headers a file goes out with: never rendered as a page of the hub's origin, never sniffed into one.
export function fileHeaders(f: Served): Record<string, string> {
  const plain = f.name.replace(/[^\u0020-\u007E]|["\\]/g, '_');
  const csp =
    f.type === 'application/pdf'
      ? "default-src 'none'; frame-ancestors 'self'"
      : "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox";
  return {
    'content-type': f.type,
    'content-disposition': `${f.inline ? 'inline' : 'attachment'}; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    'content-security-policy': csp,
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'private, max-age=31536000, immutable', // an address names one file for good
  };
}

function served(bytes: Uint8Array, type: string, name: string): Served {
  return { bytes, type, name, inline: FileType.safeParse(type).success };
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  if (Number(res.headers.get('content-length') ?? 0) > max) {
    await res.body?.cancel();
    throw new DocketError('That file is too large to show here.', 413);
  }
  const parts: Uint8Array[] = [];
  let size = 0;
  if (!res.body) return new Uint8Array();
  const chunks = res.body as AsyncIterable<Uint8Array>; // a fetch body's chunks are bytes
  for await (const part of chunks) {
    size += part.length;
    if (size > max) throw new DocketError('That file is too large to show here.', 413); // leaving the loop cancels it
    parts.push(part);
  }
  return Buffer.concat(parts);
}

// A file from Linear's upload host with the key; a redirect is followed only to that same host.
async function fetchLinear(deps: LinearDeps, key: string, start: URL): Promise<Uint8Array> {
  const get = deps.fetch ?? fetch;
  let url = start;
  for (let hop = 0; hop <= REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await get(url.href, {
        headers: { authorization: key },
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_MS),
      });
    } catch {
      throw new DocketError('Linear is not answering right now.', 502);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      let next: URL | undefined;
      try {
        next = linearUpload(new URL(res.headers.get('location') ?? '', url).href);
      } catch {
        next = undefined;
      }
      if (!next) throw new DocketError('Linear sent that file somewhere else.', 502);
      url = next;
      continue;
    }
    if ([401, 403, 404, 410].includes(res.status)) {
      await res.body?.cancel();
      throw new DocketError('Linear did not give that file.', 404);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new DocketError('Linear is not answering right now.', 502);
    }
    return readCapped(res, LINEAR_FILE_MAX);
  }
  throw new DocketError('Linear sent that file somewhere else.', 502);
}

function nameFromUrl(url: URL): string {
  const last = url.pathname.split('/').findLast((part) => part !== '') ?? '';
  try {
    return decodeURIComponent(last) || 'file';
  } catch {
    return last || 'file';
  }
}

// A Linear upload the board shows (or that was uploaded to it), for someone who can read the board.
export async function linearFile(
  ctx: Ctx,
  store: FileStore,
  deps: LinearDeps,
  who: PersonWho,
  boardRef: string,
  raw: string,
): Promise<Served> {
  const board = boardFor(ctx, who, boardRef, 'viewer');
  const url = linearUpload(raw);
  if (!url) throw new DocketError('Only Linear’s uploads are fetched.', 400);
  const kept = store.cached(url.href);
  if (kept?.board !== board.id && !boardShows(ctx, board.id, url.href)) {
    throw new DocketError('No such file on this board.', 404);
  }
  const keptBytes = kept && store.cachedBytes(kept);
  if (kept && keptBytes) return served(keptBytes, kept.type, kept.name);
  const key = keyOf(deps, board.id);
  if (!key) throw new DocketError('This board has no Linear key to fetch that file with.', 404);
  const bytes = await fetchLinear(deps, key, url);
  const sniffed = sniff(bytes);
  const type = sniffed ?? 'application/octet-stream';
  const name = sniffed
    ? safeName(nameFromUrl(url), sniffed)
    : nameFromUrl(url)
        .replace(/[^\w.-]+/g, '_')
        .slice(0, 100);
  store.saveCached({ url: url.href, type, name, size: bytes.length, at: ctx.now(), board: '', upload: '' }, bytes);
  return served(bytes, type, name);
}

// An upload, for someone who can read its board, or a board it was carried to with its issue.
export function attachment(ctx: Ctx, store: FileStore, who: PersonWho, id: string): Served {
  const found = store.upload(id);
  if (!found) throw new DocketError('No such file.', 404);
  const readable = boardsOf(ctx, who.email).some(
    ({ board }) => board.id === found.meta.board || boardShows(ctx, board.id, attachmentPath(id)),
  );
  if (!readable) throw new DocketError('No such file.', 404);
  return served(found.bytes, found.meta.type, found.meta.name);
}

// Sends the bytes to Linear's storage, where the board's issues in Linear show them; the address they are served at.
async function toLinear(deps: LinearDeps, key: string, type: FileType, name: string, bytes: Uint8Array) {
  let target;
  try {
    target = await deps.api(key).fileUpload(type, name, bytes.length);
  } catch {
    throw new DocketError('Linear did not take the file. Try again in a minute.', 502);
  }
  const put = linearPutUrl(target.uploadUrl);
  const asset = linearUpload(target.assetUrl);
  if (!put || !asset) throw new DocketError('Linear gave an upload address Docket does not use.', 502);
  const headers: Record<string, string> = {
    'content-type': type,
    'cache-control': 'public, max-age=31536000',
  };
  for (const h of target.headers) headers[h.key.toLowerCase()] = h.value;
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(put.href, {
      method: 'PUT',
      headers,
      body: bytes,
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_MS),
    });
  } catch {
    throw new DocketError('Linear did not take the file. Try again in a minute.', 502);
  }
  await res.body?.cancel();
  if (!res.ok) throw new DocketError('Linear did not take the file. Try again in a minute.', 502);
  return asset.href;
}

function linearPutUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
}

export interface UploadInput {
  board: string;
  issue?: string | undefined;
  name: string;
}

// A file for the board's Markdown, kept here; on a board synced with Linear also sent to Linear (its Markdown then
// names Linear's address, so it shows there too) and, given an issue the person can change, added to it as an
// attachment.
export async function upload(
  ctx: Ctx,
  store: FileStore,
  deps: LinearDeps,
  who: PersonWho,
  input: UploadInput,
  bytes: Uint8Array,
): Promise<Uploaded> {
  const board = boardFor(ctx, who, input.board, 'viewer');
  const issue = input.issue ? issueFor(ctx, who, input.issue, 'read').issue : undefined;
  if (issue && issue.board !== board.id) throw new DocketError('No such issue on this board.', 404);
  if (!bytes.length) throw new DocketError('The file is empty.');
  if (bytes.length > UPLOAD_MAX) throw new DocketError('A file is at most 10 MB.', 413);
  const type = sniff(bytes);
  if (!type) throw new DocketError('Only images (PNG, JPEG, GIF, WebP, AVIF, HEIC) and PDFs can be attached.', 415);
  const name = safeName(input.name, type);
  const id = randomBytes(16).toString('hex');
  const key = board.linear.on ? keyOf(deps, board.id) : '';
  const linear = key ? await toLinear(deps, key, type, name, bytes) : '';
  store.saveUpload(
    id,
    { board: board.id, type, name, size: bytes.length, at: ctx.now(), by: who.email, linear },
    bytes,
  );
  if (linear) {
    store.saveCached({ url: linear, type, name, size: bytes.length, at: ctx.now(), board: board.id, upload: id });
  }
  const url = linear || attachmentPath(id);
  let attached = false;
  if (linear && issue?.linearId && issueLevel(ctx, who, issue, board) === 'work') {
    await addLink(ctx, who, issue.id, linear, name);
    attached = true;
  }
  const markdown = type === 'application/pdf' ? `[${name}](${url})` : `![${name}](${url})`;
  return { id, name, type, size: bytes.length, url, markdown, attached };
}
