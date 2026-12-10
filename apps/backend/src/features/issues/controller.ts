// Issue routes (contracts' `docket`): read, made, edited, moved, related, linked, archived and followed.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { guarded, type Ctx } from '@/entry/docket/ctx.ts';
import { boardFor, type PersonWho } from '@/features/boards/index.ts';
import type { IssueReadsApi } from './read.service.ts';
import { acted } from './utils/acted.ts';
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
import { moveIssues } from './utils/move.ts';

export class IssuesController {
  private readonly ctx: Ctx;
  private readonly reads: IssueReadsApi;
  private readonly viewer: (req: FastifyRequest) => PersonWho;

  constructor(ctx: Ctx, reads: IssueReadsApi, viewer: (req: FastifyRequest) => PersonWho) {
    this.ctx = ctx;
    this.reads = reads;
    this.viewer = viewer;
  }

  register(app: FastifyInstance): void {
    const { ctx, reads, viewer } = this;
    const answer = (who: PersonWho, message: string, issue: Parameters<typeof acted>[3]) =>
      acted(ctx, who, message, issue);
    serve(app, docket.issue, async (i, req) => guarded(() => reads.issue(viewer(req), i.ref)));
    serve(app, docket.search, async (i, req) =>
      guarded(() => ({ ids: ctx.issues.search(boardFor(ctx, viewer(req), i.board, 'viewer').id, i.q) })),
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
    serve(app, docket.moveIssues, async (i, req) =>
      guarded(async () => {
        const results = await moveIssues(ctx, viewer(req), i.issues, i.board);
        const n = results.filter((r) => r.moved).length;
        const left = results.length - n;
        return {
          message: `Moved ${n} issue${n === 1 ? '' : 's'}${left ? `; ${left} stayed` : ''}.`,
          results,
        };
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
