// Issue routes (contracts' `docket`): made, edited, moved, related, linked, archived and followed.
import { docket, type Acted } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { boardFor, type IssueRow, type PersonWho } from '../../docket/access.ts';
import type { Ctx } from '../../docket/ctx.ts';
import { guarded } from '../../docket/utils/http.ts';
import { searchText } from './utils/reads.ts';
import {
  addLink,
  archivedOf,
  archiveIssue,
  bulk,
  createIssue,
  editIssue,
  moveIssue,
  relate,
  removeLink,
  setSubscribed,
  unarchiveIssue,
  unrelate,
} from './utils/issues.ts';

export type Answer = (who: PersonWho, message: string, issue: IssueRow | null) => Acted;

export class IssuesController {
  private readonly ctx: Ctx;
  private readonly viewer: (req: FastifyRequest) => PersonWho;
  private readonly answer: Answer;

  // `answer`: a change's message with the issue it touched as the person sees it now
  constructor(ctx: Ctx, viewer: (req: FastifyRequest) => PersonWho, answer: Answer) {
    this.ctx = ctx;
    this.viewer = viewer;
    this.answer = answer;
  }

  register(app: FastifyInstance): void {
    const { ctx, viewer, answer } = this;
    serve(app, docket.search, async (i, req) =>
      guarded(() => ({ ids: searchText(ctx, boardFor(ctx, viewer(req), i.board, 'viewer'), i.q) })),
    );
    serve(app, docket.createIssue, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        const board = boardFor(ctx, who, i.board, 'member');
        const made = await createIssue(ctx, who, board, i);
        return answer(who, `Made ${board.key}-${made.number}.`, made);
      }),
    );
    serve(app, docket.editIssue, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        return answer(who, 'Saved.', await editIssue(ctx, who, i.issue, i));
      }),
    );
    serve(app, docket.moveIssue, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        return answer(who, 'Moved.', await moveIssue(ctx, who, i.issue, i.status, i.before));
      }),
    );
    serve(app, docket.bulk, async (i, req) =>
      guarded(async () => {
        const out = await bulk(ctx, viewer(req), i.issues, i.values);
        return { message: `Changed ${out.length} issue${out.length === 1 ? '' : 's'}.`, issue: null };
      }),
    );
    serve(app, docket.relate, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        return answer(who, 'Related.', await relate(ctx, who, i.issue, i.type, i.to));
      }),
    );
    serve(app, docket.unrelate, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        return answer(who, 'Removed.', await unrelate(ctx, who, i.issue, i.relation));
      }),
    );
    serve(app, docket.addLink, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        return answer(who, 'Linked.', await addLink(ctx, who, i.issue, i.url, i.title));
      }),
    );
    serve(app, docket.removeLink, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        return answer(who, 'Removed.', await removeLink(ctx, who, i.issue, i.link));
      }),
    );
    serve(app, docket.archiveIssue, async (i, req) =>
      guarded(async () => {
        await archiveIssue(ctx, viewer(req), i.issue);
        return { message: 'Archived.', issue: null };
      }),
    );
    serve(app, docket.unarchiveIssue, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        return answer(who, 'Back on the board.', await unarchiveIssue(ctx, who, i.issue));
      }),
    );
    serve(app, docket.archived, async (i, req) =>
      guarded(() => ({ issues: archivedOf(ctx, boardFor(ctx, viewer(req), i.board, 'viewer')) })),
    );
    serve(app, docket.subscribe, async (i, req) =>
      guarded(() => {
        const who = viewer(req);
        return answer(
          who,
          i.on ? 'You follow it.' : 'You no longer follow it.',
          setSubscribed(ctx, who, i.issue, i.on),
        );
      }),
    );
  }
}
