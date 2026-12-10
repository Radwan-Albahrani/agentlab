// Run routes (contracts' `docket`): the agent owner's Start, Resume, Stop, answers and the merge's Undo.
import { docket, type Acted } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { guarded, type Ctx } from '@/entry/docket/ctx.ts';
import { Outside } from '@/entry/docket/outside.ts';
import { need } from '@/entry/docket/legacy/boards.ts';
import type { BoardRow, PersonWho } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/index.ts';
import { decide, dismissResume, resume, start, stop, undo } from './utils/owner-asks.ts';

export type Answer = (who: PersonWho, message: string, issue: IssueRow | null) => Promise<Acted>;
// the issue a person named, as far as they may see it
export type IssueFor = (
  ctx: Ctx,
  who: PersonWho,
  ref: string,
  needed: 'read' | 'work',
) => { issue: IssueRow; board: BoardRow };

interface Input {
  yes?: boolean;
  text?: string;
}

export class RunsController extends Context.Service<
  RunsController,
  {
    readonly routes: (
      app: FastifyInstance,
      viewer: (req: FastifyRequest) => PersonWho,
      answer: Answer,
      issueFor: IssueFor,
    ) => void;
  }
>()('agentlab/runs/RunsController', {
  make: Effect.gen(function* runsController() {
    const outside = yield* Outside;
    // what the parts not yet on Effect do, as an Effect that fails with what they threw
    const attempt = <A>(work: () => Promise<A> | A) =>
      Effect.tryPromise({ try: () => Promise.resolve(work()), catch: (error) => error });
    return {
      routes: (app, viewer, answer, issueFor) => {
        const ctx = Effect.runSync(outside.sync((c) => c));
        // a route that does `fn` to the issue as the viewer, and answers with its message and the issue's card
        const run =
          (fn: (who: PersonWho, issue: IssueRow, input: Input) => Promise<string>) =>
          (i: { issue: string } & Input, req: FastifyRequest) =>
            guarded(() =>
              Effect.runPromise(
                Effect.gen(function* runRoute() {
                  const who = viewer(req);
                  const { issue } = issueFor(ctx, who, i.issue, 'read');
                  const message = yield* attempt(() => fn(who, issue, i));
                  return yield* attempt(() => answer(who, message, issue));
                }),
              ),
            );
        serve(
          app,
          docket.start,
          run((who, issue) => start(ctx, who, issue, need(ctx, who, issue, 'work'))),
        );
        serve(
          app,
          docket.stop,
          run((who, issue) => stop(ctx, who, issue)),
        );
        serve(
          app,
          docket.resume,
          run((who, issue) => resume(ctx, who, issue, need(ctx, who, issue, 'work'))),
        );
        serve(
          app,
          docket.dismissResume,
          run((who, issue) => Promise.resolve(dismissResume(ctx, who, issue))),
        );
        serve(
          app,
          docket.decide,
          run((who, issue, i) => decide(ctx, who, issue, need(ctx, who, issue, 'read'), i.yes === true, i.text ?? '')),
        );
        serve(
          app,
          docket.undo,
          run((who, issue) => undo(ctx, who, issue)),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
