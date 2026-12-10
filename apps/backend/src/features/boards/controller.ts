// Board routes (contracts' `docket`): boards, members, invitations, grants, statuses, labels, projects, views, pipeline.
import { docket } from '@agentlab/core/docket';
import { serve } from '@agentlab/platform/rpc/fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { guarded, type Ctx } from '@/entry/docket/ctx.ts';
import { unchanged } from '@/utils/http.ts';
import type { BoardReadsApi } from '@/features/issues/index.ts';
import type { BoardRow, PersonWho } from './types.ts';
import { boardFor } from './utils/access.ts';
import {
  answerInvite,
  archiveBoard,
  createBoard,
  deleteView,
  editBoard,
  removeMember,
  restoreBoard,
  saveView,
  setGrant,
  setLabels,
  setMember,
  setPipeline,
  setProjects,
  setStatuses,
} from './utils/boards.ts';

// What the routes need of the rest of the service, given by it (the pipeline and the deletion need this feature).
export interface BoardsOutside {
  remove(who: PersonWho, ref: string, confirm: string): Promise<BoardRow>; // the board, with what it holds, gone
  pickUp(board: string): Promise<void>; // the pipeline looks at the board's ready issues
  dropAgents(who: PersonWho, board: BoardRow, email: string): Promise<void>; // someone left: their agents stop work
}

export class BoardsController {
  private readonly ctx: Ctx;
  private readonly reads: BoardReadsApi;
  private readonly viewer: (req: FastifyRequest) => PersonWho;
  private readonly outside: BoardsOutside;

  constructor(ctx: Ctx, reads: BoardReadsApi, viewer: (req: FastifyRequest) => PersonWho, outside: BoardsOutside) {
    this.ctx = ctx;
    this.reads = reads;
    this.viewer = viewer;
    this.outside = outside;
  }

  register(app: FastifyInstance): void {
    const { ctx, reads, viewer, outside } = this;
    serve(app, docket.boards, async (_i, req) => guarded(() => reads.boards(viewer(req))));
    serve(app, docket.board, async (i, req, reply) =>
      guarded(async () => {
        const view = await reads.board(viewer(req), i.board);
        void reply.header('etag', `W/"${view.version}"`);
        if (unchanged(req.headers['if-none-match'], view.version)) return reply.code(304).send() as never;
        return view;
      }),
    );
    serve(app, docket.closed, async (i, req) => guarded(() => reads.closed(viewer(req), i.board, i.before)));
    serve(app, docket.createBoard, async (i, req) =>
      guarded(() => {
        const board = createBoard(ctx, viewer(req), i.kind, i.key, i.name);
        return { message: `Made ${board.key}.`, issue: null };
      }),
    );
    serve(app, docket.editBoard, async (i, req) =>
      guarded(() => {
        editBoard(ctx, viewer(req), i.board, i);
        return { message: 'Saved.', issue: null };
      }),
    );
    serve(app, docket.archiveBoard, async (i, req) =>
      guarded(() => {
        archiveBoard(ctx, viewer(req), i.board);
        return { message: 'Board archived.', issue: null };
      }),
    );
    serve(app, docket.restoreBoard, async (i, req) =>
      guarded(() => {
        const board = restoreBoard(ctx, viewer(req), i.board);
        return { message: `${board.name} is back.`, issue: null };
      }),
    );
    serve(app, docket.deleteBoard, async (i, req) =>
      guarded(async () => {
        const board = await outside.remove(viewer(req), i.board, i.confirm);
        return { message: `Deleted ${board.name}.`, issue: null };
      }),
    );
    serve(app, docket.setMember, async (i, req) =>
      guarded(async () => {
        await setMember(ctx, viewer(req), i.board, i.email, i.role);
        return { message: 'Saved.', issue: null };
      }),
    );
    serve(app, docket.removeMember, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        await outside.dropAgents(who, removeMember(ctx, who, i.board, i.email), i.email.trim().toLowerCase());
        return { message: 'Removed.', issue: null };
      }),
    );
    serve(app, docket.answerInvite, async (i, req) =>
      guarded(async () => ({
        message: await answerInvite(ctx, viewer(req), i.board, i.email, i.accept, i.role),
        issue: null,
      })),
    );
    serve(app, docket.setGrant, async (i, req) =>
      guarded(() => ({ message: setGrant(ctx, viewer(req), i.board, i.agent, i.level), issue: null })),
    );
    serve(app, docket.setStatuses, async (i, req) =>
      guarded(() => {
        setStatuses(ctx, viewer(req), i.board, i.statuses);
        return { message: 'Statuses saved.', issue: null };
      }),
    );
    serve(app, docket.setLabels, async (i, req) =>
      guarded(() => {
        setLabels(ctx, viewer(req), i.board, i.labels);
        return { message: 'Labels saved.', issue: null };
      }),
    );
    serve(app, docket.setProjects, async (i, req) =>
      guarded(() => {
        setProjects(ctx, viewer(req), i.board, i.projects);
        return { message: 'Projects saved.', issue: null };
      }),
    );
    serve(app, docket.saveView, async (i, req) =>
      guarded(() => ({
        message: `Saved the view ${saveView(ctx, viewer(req), i.board, i.view)}.`,
        issue: null,
      })),
    );
    serve(app, docket.deleteView, async (i, req) =>
      guarded(() => {
        deleteView(ctx, viewer(req), i.board, i.view);
        return { message: 'View removed.', issue: null };
      }),
    );
    serve(app, docket.setPipeline, async (i, req) =>
      guarded(async () => {
        const who = viewer(req);
        setPipeline(ctx, who, i.board, i.pipeline);
        await outside.pickUp(boardFor(ctx, who, i.board, 'owner').id);
        return { message: 'Saved.', issue: null };
      }),
    );
  }
}
