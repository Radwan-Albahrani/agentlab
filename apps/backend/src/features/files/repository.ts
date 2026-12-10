// The files' storage: the uploads and the Linear cache on disk (utils/store.ts), and which files a board's issues,
// comments and links show.
import { and, eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Docket } from '@/entry/docket/base.ts';
import { comments } from '@/features/comments/index.ts';
import { issues, links } from '@/features/issues/index.ts';
import type { Cached, FileStore, Upload } from './utils/store.ts';

export interface FilesStorage {
  upload(id: string): { meta: Upload; bytes: Buffer } | undefined;
  saveUpload(id: string, meta: Upload, bytes: Uint8Array): void;
  cached(url: string): Cached | undefined;
  cachedBytes(meta: Cached): Buffer | undefined;
  saveCached(meta: Cached, bytes?: Uint8Array): void;
  // a deleted board's files, off the disk; how many went
  forgetBoard(board: string): number;
  // whether the board's issues, comments or links hold `needle` (a file's address)
  boardShows(board: string, needle: string): boolean;
}

export class FilesRepository extends Context.Service<FilesRepository, FilesStorage>()('docket/FilesRepository') {
  static layer(store: FileStore): Layer.Layer<FilesRepository, never, Docket> {
    return Layer.effect(
      FilesRepository,
      Effect.map(Docket, ({ db }) => ({
        upload: (id) => store.upload(id),
        saveUpload: (id, meta, bytes) => {
          store.saveUpload(id, meta, bytes);
        },
        cached: (url) => store.cached(url),
        cachedBytes: (meta) => store.cachedBytes(meta),
        saveCached: (meta, bytes) => {
          store.saveCached(meta, bytes);
        },
        forgetBoard: (board) => store.forgetBoard(board),
        boardShows: (board, needle) => {
          const inIssue = db
            .select({ id: issues.id })
            .from(issues)
            .where(and(eq(issues.board, board), sql`instr(${issues.body}, ${needle}) > 0`))
            .get();
          if (inIssue) return true;
          const inComment = db
            .select({ id: comments.id })
            .from(comments)
            .innerJoin(issues, eq(comments.issue, issues.id))
            .where(
              and(eq(issues.board, board), eq(comments.deleted, false), sql`instr(${comments.body}, ${needle}) > 0`),
            )
            .get();
          if (inComment) return true;
          const inLinks = db
            .select({ id: links.id })
            .from(links)
            .innerJoin(issues, eq(links.issue, issues.id))
            .where(and(eq(issues.board, board), eq(links.url, needle)))
            .get();
          return inLinks !== undefined;
        },
      })),
    );
  }
}
