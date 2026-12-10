// Comment routes (contracts' `docket`): written, edited, deleted, reacted to, resolved and shared with Linear.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { guarded, type Ctx } from '@/entry/docket/ctx.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import { acted } from '@/features/issues/index.ts';
import { comment, deleteComment, editComment, react, resolveThread, shareComment } from './utils/comments.ts';

export class CommentsController {
  private readonly ctx: Ctx;
  private readonly viewer: (req: FastifyRequest) => PersonWho;

  constructor(ctx: Ctx, viewer: (req: FastifyRequest) => PersonWho) {
    this.ctx = ctx;
    this.viewer = viewer;
  }

  register(app: FastifyInstance): void {
    const { ctx, viewer } = this;
    serve(app, docket.comment, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        const out = await comment(ctx, who, i.issue, i.body, i.parent ?? '', i.id);
        return acted(
          ctx,
          who,
          out.asked.length ? `Asked ${out.asked.join(', ')}.` : 'Commented.',
          ctx.issues.get(out.comment.issue),
        );
      }),
    );
    serve(app, docket.editComment, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        return acted(ctx, who, 'Saved.', await editComment(ctx, who, i.comment, i.body));
      }),
    );
    serve(app, docket.deleteComment, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        return acted(ctx, who, 'Comment deleted.', await deleteComment(ctx, who, i.comment));
      }),
    );
    serve(app, docket.react, async (i, req) =>
      guarded(() => {
        const who = viewer(req);
        const row = react(ctx, who, i.comment, i.emoji);
        return acted(ctx, who, '', ctx.issues.get(row.issue));
      }),
    );
    serve(app, docket.resolveThread, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        const { issue } = await resolveThread(ctx, who, i.comment, i.resolved);
        return acted(ctx, who, i.resolved ? 'Resolved.' : 'Opened again.', issue);
      }),
    );
    serve(app, docket.shareComment, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        const issue = await shareComment(ctx, who, i.comment);
        return acted(ctx, who, 'It goes to Linear, naming who wrote it.', issue);
      }),
    );
  }
}
