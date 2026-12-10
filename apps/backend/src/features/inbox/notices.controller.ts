// Docket's inbox routes (contracts' `docket`): a person's notices and Needs-you rows, read, marked and dismissed.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DocketError, guarded, type Ctx } from '@/entry/docket/ctx.ts';
import { agentsOf } from '@/entry/docket/legacy/boards.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import { resumesOf } from '@/features/runs/index.ts';
import { dismissNotice, docketInbox, docketNeeds, markNotice, readInbox } from './utils/notices.ts';

export class NoticesController {
  private readonly ctx: Ctx;
  private readonly viewer: (req: FastifyRequest) => PersonWho;

  constructor(ctx: Ctx, viewer: (req: FastifyRequest) => PersonWho) {
    this.ctx = ctx;
    this.viewer = viewer;
  }

  register(app: FastifyInstance): void {
    const { ctx, viewer } = this;
    serve(app, docket.inbox, async (_i, req) => guarded(() => docketInbox(ctx, viewer(req).email)));
    serve(app, docket.needs, async (_i, req) =>
      guarded(async () => {
        const email = viewer(req).email;
        return { ...(await docketNeeds(ctx, email)), resumes: resumesOf(ctx, agentsOf(ctx, email)) };
      }),
    );
    serve(app, docket.readInbox, async (i, req) =>
      guarded(() => {
        const issue = i.issue ? ctx.issues.find(i.issue) : undefined;
        // an issue named but gone (deleted, or a page open from before) reads nothing, never the whole inbox
        if (!i.issue || issue) readInbox(ctx, viewer(req).email, issue?.id);
        return { message: '', issue: null };
      }),
    );
    serve(app, docket.markNotice, async (i, req) =>
      guarded(() => {
        if (!markNotice(ctx, viewer(req).email, i.notice, i.read)) {
          throw new DocketError('No such notice in your inbox.', 404);
        }
        return { message: i.read ? 'Marked read' : 'Marked unread', issue: null };
      }),
    );
    serve(app, docket.dismissNotice, async (i, req) =>
      guarded(() => {
        if (!dismissNotice(ctx, viewer(req).email, i.notice)) {
          throw new DocketError('No such notice in your inbox.', 404);
        }
        return { message: 'Dismissed', issue: null };
      }),
    );
  }
}
