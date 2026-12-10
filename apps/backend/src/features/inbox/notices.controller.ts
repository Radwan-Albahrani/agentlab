// Docket's inbox routes (contracts' `docket`): a person's notices and Needs-you rows, read, marked and dismissed.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DocketError, guarded, type Ctx } from '@/entry/docket/ctx.ts';
import { agentsOf } from '@/entry/docket/legacy/boards.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import { resumesOf } from '@/features/runs/index.ts';
import { InboxNoticesService } from './notices.service.ts';

export class InboxNoticesController extends Context.Service<
  InboxNoticesController,
  {
    readonly routes: (app: FastifyInstance, ctx: Ctx, viewer: (req: FastifyRequest) => PersonWho) => void;
  }
>()('agentlab/inbox/InboxNoticesController', {
  make: Effect.gen(function* make() {
    const notices = yield* InboxNoticesService;
    const goAsync = <A>(work: Effect.Effect<A, DocketError>) => guarded(() => Effect.runPromise(work));
    return {
      routes: (app, ctx, viewer) => {
        serve(app, docket.inbox, (_i, req) => goAsync(notices.docketInbox(ctx, viewer(req).email)));
        serve(app, docket.needs, (_i, req) => {
          const email = viewer(req).email;
          return goAsync(
            Effect.map(notices.docketNeeds(ctx, email), (needs) => ({
              ...needs,
              resumes: resumesOf(ctx, agentsOf(ctx, email)),
            })),
          );
        });
        serve(app, docket.readInbox, (i, req) => {
          const issue = i.issue ? ctx.issues.find(i.issue) : undefined;
          // an issue named but gone (deleted, or a page open from before) reads nothing, never the whole inbox
          const read = !i.issue || issue ? notices.readInbox(viewer(req).email, issue?.id) : Effect.succeed(0);
          return goAsync(Effect.as(read, { message: '', issue: null }));
        });
        serve(app, docket.markNotice, (i, req) =>
          goAsync(
            Effect.flatMap(notices.markNotice(viewer(req).email, i.notice, i.read), (marked) =>
              marked
                ? Effect.succeed({ message: i.read ? 'Marked read' : 'Marked unread', issue: null })
                : Effect.fail(new DocketError('No such notice in your inbox.', 404)),
            ),
          ),
        );
        serve(app, docket.dismissNotice, (i, req) =>
          goAsync(
            Effect.flatMap(notices.dismissNotice(viewer(req).email, i.notice), (gone) =>
              gone
                ? Effect.succeed({ message: 'Dismissed', issue: null })
                : Effect.fail(new DocketError('No such notice in your inbox.', 404)),
            ),
          ),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(InboxNoticesService.layer));
}
