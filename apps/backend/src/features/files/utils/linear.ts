// Files and Linear's upload host: a file fetched with the board's key (a redirect is followed only to that same
// host), and one sent to Linear's storage.
import { linearUpload, type FileType } from '@agentlab/core/docket';
import { DocketError } from '../../../entry/docket/ctx.ts';
import type { LinearDeps } from '../../linear-sync/index.ts';

export const LINEAR_FILE_MAX = 25 * 1024 * 1024; // bytes of one Linear file Docket shows
const REDIRECTS = 3;
const FETCH_MS = 30_000;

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
export async function fetchLinear(deps: LinearDeps, key: string, start: URL): Promise<Uint8Array> {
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

export function nameFromUrl(url: URL): string {
  const last = url.pathname.split('/').findLast((part) => part !== '') ?? '';
  try {
    return decodeURIComponent(last) || 'file';
  } catch {
    return last || 'file';
  }
}

function linearPutUrl(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
}

// Sends the bytes to Linear's storage, where the board's issues in Linear show them; the address they are served at.
export async function toLinear(deps: LinearDeps, key: string, type: FileType, name: string, bytes: Uint8Array) {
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
