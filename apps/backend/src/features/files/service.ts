// Files on boards: an upload's bytes and the images of issues imported from Linear, each served only to whoever can read
// a board that shows it; the Linear ones fetched from Linear's upload host alone with the board's key.
import { randomBytes } from 'node:crypto';
import { UPLOAD_MAX, linearUpload, type FileType, type Uploaded } from '@agentlab/core/docket';
import { Context, Effect, Layer } from 'effect';
import { DocketCtx, DocketError } from '@/entry/docket/ctx.ts';
import { boardFor, issueLevel, type PersonWho } from '@/features/boards/index.ts';
import { addLink, issueFor } from '@/features/issues/index.ts';
import { keyOf, type LinearDeps } from '@/features/linear/index.ts';
import { FilesRepository } from './repository.ts';
import { fetchLinear, nameFromUrl, toLinear } from './utils/linear.ts';
import { served, type Served } from './utils/serve.ts';
import { sniff, safeName } from './utils/sniff.ts';
import { attachmentPath } from './utils/store.ts';

export interface UploadInput {
  board: string;
  issue?: string | undefined;
  name: string;
}

export interface FilesApi {
  // a Linear upload the board shows (or that was uploaded to it), for someone who can read the board
  linearFile(who: PersonWho, boardRef: string, raw: string): Promise<Served>;
  // an upload, for someone who can read its board, or a board it was carried to with its issue
  attachment(who: PersonWho, id: string): Served;
  // a file for the board's Markdown, kept here; on a board synced with Linear also sent to Linear (its Markdown then
  // names Linear's address, so it shows there too) and, given an issue the person can change, added to it as an
  // attachment
  upload(who: PersonWho, input: UploadInput, bytes: Uint8Array): Promise<Uploaded>;
  // a deleted board's files, off the disk; how many went
  forgetBoard(board: string): number;
}

export class FilesService extends Context.Service<FilesService, FilesApi>()('docket/FilesService') {
  static layer(linear: LinearDeps): Layer.Layer<FilesService, never, DocketCtx | FilesRepository> {
    return Layer.effect(
      FilesService,
      Effect.gen(function* filesService() {
        const ctx = yield* DocketCtx;
        const repo = yield* FilesRepository;
        return {
          linearFile: async (who, boardRef, raw) => {
            const board = boardFor(ctx, who, boardRef, 'viewer');
            const url = linearUpload(raw);
            if (!url) throw new DocketError('Only Linear’s uploads are fetched.', 400);
            const kept = repo.cached(url.href);
            if (kept?.board !== board.id && !repo.boardShows(board.id, url.href)) {
              throw new DocketError('No such file on this board.', 404);
            }
            const keptBytes = kept && repo.cachedBytes(kept);
            if (kept && keptBytes) return served(keptBytes, kept.type, kept.name);
            const key = keyOf(linear, board.id);
            if (!key) throw new DocketError('This board has no Linear key to fetch that file with.', 404);
            const bytes = await fetchLinear(linear, key, url);
            const sniffed = sniff(bytes);
            const type = sniffed ?? 'application/octet-stream';
            const name = sniffed
              ? safeName(nameFromUrl(url), sniffed)
              : nameFromUrl(url)
                  .replace(/[^\w.-]+/g, '_')
                  .slice(0, 100);
            repo.saveCached(
              { url: url.href, type, name, size: bytes.length, at: ctx.now(), board: '', upload: '' },
              bytes,
            );
            return served(bytes, type, name);
          },
          attachment: (who, id) => {
            const found = repo.upload(id);
            if (!found) throw new DocketError('No such file.', 404);
            const readable = ctx.boards
              .boardsOf(who.email)
              .some(({ board }) => board.id === found.meta.board || repo.boardShows(board.id, attachmentPath(id)));
            if (!readable) throw new DocketError('No such file.', 404);
            return served(found.bytes, found.meta.type, found.meta.name);
          },
          upload: async (who, input, bytes) => {
            const board = boardFor(ctx, who, input.board, 'viewer');
            const issue = input.issue ? issueFor(ctx, who, input.issue, 'read').issue : undefined;
            if (issue && issue.board !== board.id) throw new DocketError('No such issue on this board.', 404);
            if (!bytes.length) throw new DocketError('The file is empty.');
            if (bytes.length > UPLOAD_MAX) throw new DocketError('A file is at most 10 MB.', 413);
            const type: FileType | undefined = sniff(bytes);
            if (!type)
              throw new DocketError('Only images (PNG, JPEG, GIF, WebP, AVIF, HEIC) and PDFs can be attached.', 415);
            const name = safeName(input.name, type);
            const id = randomBytes(16).toString('hex');
            const key = board.linear.on ? keyOf(linear, board.id) : '';
            const address = key ? await toLinear(linear, key, type, name, bytes) : '';
            repo.saveUpload(
              id,
              { board: board.id, type, name, size: bytes.length, at: ctx.now(), by: who.email, linear: address },
              bytes,
            );
            if (address) {
              repo.saveCached({
                url: address,
                type,
                name,
                size: bytes.length,
                at: ctx.now(),
                board: board.id,
                upload: id,
              });
            }
            const url = address || attachmentPath(id);
            let attached = false;
            if (address && issue?.linearId && issueLevel(ctx, who, issue, board) === 'work') {
              await addLink(ctx, who, issue.id, address, name);
              attached = true;
            }
            const markdown = type === 'application/pdf' ? `[${name}](${url})` : `![${name}](${url})`;
            return { id, name, type, size: bytes.length, url, markdown, attached };
          },
          forgetBoard: (board) => repo.forgetBoard(board),
        };
      }),
    );
  }
}
