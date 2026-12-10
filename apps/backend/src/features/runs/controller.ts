// Run routes (contracts' `docket`): the agent owner's Start, Resume, Stop, answers and the merge's Undo.
import { docket, type Acted } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { guarded, type Ctx } from '@/entry/docket/ctx.ts';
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

export class RunsController {
  private readonly ctx: Ctx;
  private readonly viewer: (req: FastifyRequest) => PersonWho;
  private readonly answer: Answer;
  private readonly issueFor: IssueFor;

  constructor(ctx: Ctx, viewer: (req: FastifyRequest) => PersonWho, answer: Answer, issueFor: IssueFor) {
    this.ctx = ctx;
    this.viewer = viewer;
    this.answer = answer;
    this.issueFor = issueFor;
  }

  // a route that does `fn` to the issue as the viewer, and answers with its message and the issue's card
  private run(fn: (who: PersonWho, issue: IssueRow, input: Input) => Promise<string>) {
    return async (i: { issue: string } & Input, req: FastifyRequest) =>
      guarded(async () => {
        const who = this.viewer(req);
        const { issue } = this.issueFor(this.ctx, who, i.issue, 'read');
        return this.answer(who, await fn(who, issue, i), issue);
      });
  }

  register(app: FastifyInstance): void {
    const { ctx } = this;
    serve(
      app,
      docket.start,
      this.run((who, issue) => start(ctx, who, issue, need(ctx, who, issue, 'work'))),
    );
    serve(
      app,
      docket.stop,
      this.run((who, issue) => stop(ctx, who, issue)),
    );
    serve(
      app,
      docket.resume,
      this.run((who, issue) => resume(ctx, who, issue, need(ctx, who, issue, 'work'))),
    );
    serve(
      app,
      docket.dismissResume,
      this.run((who, issue) => Promise.resolve(dismissResume(ctx, who, issue))),
    );
    serve(
      app,
      docket.decide,
      this.run((who, issue, i) => decide(ctx, who, issue, need(ctx, who, issue, 'read'), i.yes === true, i.text ?? '')),
    );
    serve(
      app,
      docket.undo,
      this.run((who, issue) => undo(ctx, who, issue)),
    );
  }
}
