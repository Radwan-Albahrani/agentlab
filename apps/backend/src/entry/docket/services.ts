// The features' services over the service's base, and the Ctx the rest of the service works with.
import { Effect, Layer } from 'effect';
import { AgentLinkOptions, AgentLinkService, type LinkOptions, type LinksApi } from '@/features/agent-link/index.ts';
import { Database } from '@/core/database.ts';
import { Transaction } from '@/core/transaction.ts';
import { DocketCtx, type Above, type Ctx } from '@/entry/docket/ctx.ts';
import { Docket, type DocketBase } from '@/entry/docket/base.ts';
import { Outside } from '@/entry/docket/outside.ts';
import { syncOf } from '@/entry/docket/legacy/run.ts';
import {
  BoardsAccessService,
  BoardsController,
  BoardsEditService,
  BoardsLayer,
  BoardsService,
} from '@/features/boards/index.ts';
import { CommentsController, CommentsEditService, CommentsLayer, CommentsService } from '@/features/comments/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import { DocketMcpService, type DocketMcpApi } from '@/features/docket-mcp/index.ts';
import { FilesConfig, FilesController, FilesLayer, FilesService } from '@/features/files/index.ts';
import {
  IssuesBoardReadController,
  IssuesBoardReadService,
  IssuesController,
  IssuesEditService,
  IssuesLayer,
  IssuesReadService,
  IssuesService,
} from '@/features/issues/index.ts';
import {
  LinearClient,
  LinearController,
  LinearJobs,
  LinearKeysService,
  LinearLayer,
  LinearService,
} from '@/features/linear/index.ts';
import { MentionViewLayer, MentionsViewService } from '@/features/mentions/index.ts';
import { PeopleController, PeopleService } from '@/features/people/index.ts';
import {
  RunsController,
  RunsViewService,
  archived,
  assigned,
  closed,
  isRunning,
  moved,
  pickUp,
  pushLinear,
  resumeOf,
  runOf,
  runsOf,
  slotsAhead,
  startWhy,
  stopRun,
  textOf,
  unblocked,
  waitingOnAll,
  waitsOn,
} from '@/features/runs/index.ts';
import { InboxNoticesController, InboxNoticesService } from '@/features/inbox/index.ts';

// What the features reach in one above them: the notices through their service, the runs' rules as they are.
const aboveOf = (notices: InboxNoticesService['Service']): Above => ({
  addNotice: (ctx, n) => Effect.runPromise(notices.addNotice(ctx, n)),
  archived,
  assigned,
  closed,
  followers: (_ctx, issue) => Effect.runSync(notices.followers(issue)),
  isRunning,
  moved,
  pickUp,
  pushLinear,
  resumeOf,
  runOf,
  runsOf,
  slotsAhead,
  startWhy,
  stopRun,
  tellClosed: (ctx, issue, board, from, to, by) =>
    Effect.runPromise(notices.tellClosed(ctx, issue, board, from, to, by)),
  textOf,
  unblocked,
  waitingOnAll,
  waitsOn,
});

// What the service is given from outside its features: where the files are kept, where the Linear keys are kept, and
// Linear itself (LinearClient.layer; a fake in the tests).
export type Edge = FilesConfig | LinearKeysService | LinearClient;

// The edge as the service runs it: the files folder and the secrets folder, and the real Linear.
export const edgeOf = (files: string, secrets: string): Layer.Layer<Edge> =>
  Layer.mergeAll(FilesConfig.layer(files), LinearKeysService.layer(secrets), LinearClient.layer);

type Needs =
  | Docket
  | PeopleService
  | PeopleController
  | InboxNoticesService
  | InboxNoticesController
  | CompanionsViewService
  | RunsViewService
  | RunsController
  | BoardsService
  | BoardsAccessService
  | BoardsEditService
  | BoardsController
  | IssuesService
  | IssuesEditService
  | IssuesReadService
  | IssuesBoardReadService
  | IssuesController
  | IssuesBoardReadController
  | CommentsService
  | CommentsEditService
  | CommentsController
  | FilesService
  | FilesController
  | LinearService
  | LinearJobs
  | LinearController
  | MentionsViewService;

const contextOf: Effect.Effect<Ctx, never, Needs> = Effect.gen(function* context() {
  const base = yield* Docket;
  const boards = yield* BoardsService;
  const access = yield* BoardsAccessService;
  const issues = yield* IssuesService;
  const comments = yield* CommentsService;
  const mentionViews = yield* MentionsViewService;
  const people = yield* PeopleService;
  const inboxNotices = yield* InboxNoticesService;
  return {
    ...base,
    above: aboveOf(inboxNotices),
    people: syncOf(people),
    companions: yield* CompanionsViewService,
    runs: yield* RunsViewService,
    services: {
      boards,
      boardsAccess: access,
      boardsEdit: yield* BoardsEditService,
      issues,
      issueEdit: yield* IssuesEditService,
      issueRead: yield* IssuesReadService,
      boardRead: yield* IssuesBoardReadService,
      comments,
      commentsEdit: yield* CommentsEditService,
      files: yield* FilesService,
      linear: yield* LinearService,
      linearJobs: yield* LinearJobs,
      mentionViews,
      people,
      peopleController: yield* PeopleController,
      inboxNotices,
      inboxNoticesController: yield* InboxNoticesController,
      boardsController: yield* BoardsController,
      issuesController: yield* IssuesController,
      boardReadController: yield* IssuesBoardReadController,
      commentsController: yield* CommentsController,
      filesController: yield* FilesController,
      linearController: yield* LinearController,
      runsController: yield* RunsController,
    },
    boards: syncOf(boards),
    access: syncOf(access),
    issues: syncOf(issues),
    comments: syncOf(comments),
    mentions: syncOf(mentionViews),
  };
});

// The Ctx as a service, made over the features below. The features reach it (and so each other, across the layers)
// through Outside, which resolves it when used.
export const docketOf = (base: DocketBase, edge: Layer.Layer<Edge>): Layer.Layer<DocketCtx> => {
  let made: Ctx | undefined;
  const outside = Outside.layer(() => {
    if (!made) throw new Error('the Docket context is used before it is made');
    return made;
  });
  const shared = Layer.mergeAll(Transaction.layer, outside, edge).pipe(
    Layer.provideMerge(Layer.mergeAll(Layer.succeed(Docket, base), Layer.succeed(Database, base.db))),
  );
  // each feature is built over the ones below it: files, mentions and Linear over comments, over issues, over boards
  const features = Layer.mergeAll(
    PeopleService.layer,
    PeopleController.layer,
    InboxNoticesService.layer,
    InboxNoticesController.layer,
    CompanionsViewService.layer,
    RunsViewService.layer,
    RunsController.layer,
    FilesLayer,
    MentionViewLayer,
    LinearLayer,
  ).pipe(
    Layer.provideMerge(CommentsLayer),
    Layer.provideMerge(IssuesLayer),
    Layer.provideMerge(BoardsLayer),
    Layer.provideMerge(shared),
  );
  const context = Effect.map(contextOf, (ctx) => {
    made = ctx;
    return ctx;
  });
  return Layer.effect(DocketCtx, context).pipe(Layer.provide(features));
};

// Docket's MCP server for the agents' chats, over the Ctx; its sessions live as long as the service made here.
export function mcpOf(ctx: Ctx): DocketMcpApi {
  const layer = DocketMcpService.layer.pipe(Layer.provide(Layer.succeed(DocketCtx, ctx)));
  return Effect.runSync(Effect.service(DocketMcpService).pipe(Effect.provide(layer)));
}

// The links to the agents the service dials, over the Ctx and its MCP server.
export function linksOf(ctx: Ctx, mcp: DocketMcpApi, opts: LinkOptions): LinksApi {
  const layer = AgentLinkService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DocketCtx, ctx),
        Layer.succeed(DocketMcpService, mcp),
        Layer.succeed(AgentLinkOptions, opts),
      ),
    ),
  );
  return Effect.runSync(Effect.service(AgentLinkService).pipe(Effect.provide(layer)));
}
