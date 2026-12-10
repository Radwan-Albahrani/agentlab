// File routes (contracts' `docketFiles`): raw, bytes in and out, each for whoever can read the board that shows the file.
import { docketFiles, UPLOAD_MAX } from '@agentlab/core/docket';
import { refuse } from '@agentlab/platform/rpc/fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { guarded } from '@/entry/docket/ctx.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import type { FilesApi } from './service.ts';
import { fileHeaders, type Served } from './utils/serve.ts';

export class FilesController {
  private readonly files: FilesApi;
  private readonly viewer: (req: FastifyRequest) => PersonWho;

  constructor(files: FilesApi, viewer: (req: FastifyRequest) => PersonWho) {
    this.files = files;
    this.viewer = viewer;
  }

  private queryOf<S extends z.ZodType>(schema: S, req: FastifyRequest): z.output<S> {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) throw refuse(400, z.prettifyError(parsed.error));
    return parsed.data;
  }

  private send(reply: FastifyReply, f: Served) {
    return reply.code(200).headers(fileHeaders(f)).send(Buffer.from(f.bytes));
  }

  register(app: FastifyInstance): void {
    const { files, viewer } = this;
    app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });
    app.get(docketFiles.linear.path, async (req, reply) => {
      const who = viewer(req);
      const i = this.queryOf(docketFiles.linear.input, req);
      return this.send(reply, await guarded(() => files.linearFile(who, i.board, i.url)));
    });
    app.get(docketFiles.attachment.path, async (req, reply) => {
      const who = viewer(req);
      const i = this.queryOf(docketFiles.attachment.input, req);
      return this.send(reply, await guarded(() => files.attachment(who, i.id)));
    });
    app.post(docketFiles.upload.path, { bodyLimit: UPLOAD_MAX }, async (req) => {
      const who = viewer(req);
      const i = this.queryOf(docketFiles.upload.input, req);
      if (!Buffer.isBuffer(req.body)) throw refuse(415, 'Send the file’s bytes as the body.');
      const body = req.body;
      return docketFiles.upload.output.parse(await guarded(() => files.upload(who, i, new Uint8Array(body))));
    });
  }
}
