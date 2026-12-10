// The features' services over the service's base, and the Ctx the rest of the service works with.
import { Effect, Layer } from 'effect';
import { DocketCtx, type Above, type Ctx } from '@/entry/docket/ctx.ts';
import { Docket, type DocketBase } from '@/entry/docket/base.ts';
import { BoardsService } from '@/features/boards/index.ts';
import { CommentsService, commentsOf } from '@/features/comments/index.ts';
import { CompanionViewService } from '@/features/companions/index.ts';
import { DocketMcpService, type DocketMcpApi } from '@/features/docket-mcp/index.ts';
import { FilesRepository, FilesService, type FileStore } from '@/features/files/index.ts';
import { BoardReadService, IssueReadService, IssuesService, keepKeys, moveOrphaned } from '@/features/issues/index.ts';
import { LinearAccess, LinearService, type LinearDeps } from '@/features/linear/index.ts';
import { MentionViewRepository, askCompanion, mentionsOf } from '@/features/mentions/index.ts';
import { People } from '@/features/people/index.ts';
import {
  RunViews,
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
import { addNotice, followers, tellClosed } from '@/features/inbox/index.ts';

const above: Above = {
  addNotice,
  askCompanion,
  archived,
  assigned,
  closed,
  commentsOf,
  followers,
  isRunning,
  keepKeys,
  mentionsOf,
  moved,
  moveOrphaned,
  pickUp,
  pushLinear,
  resumeOf,
  runOf,
  runsOf,
  slotsAhead,
  startWhy,
  stopRun,
  tellClosed,
  textOf,
  unblocked,
  waitingOnAll,
  waitsOn,
};

// The issues read boards, so one layer makes both.
const boardsAndIssues = IssuesService.layer.pipe(Layer.provideMerge(BoardsService.layer));

export const featuresOf = (base: DocketBase) =>
  Layer.mergeAll(
    People.layer,
    CompanionViewService.layer,
    RunViews.layer,
    MentionViewRepository.layer,
    CommentsService.layer,
    boardsAndIssues,
  ).pipe(Layer.provideMerge(Layer.succeed(Docket, base)));

type Services =
  | Docket
  | People
  | CompanionViewService
  | RunViews
  | MentionViewRepository
  | BoardsService
  | IssuesService
  | CommentsService;

export const contextOf: Effect.Effect<Ctx, never, Services> = Effect.gen(function* context() {
  const base = yield* Docket;
  return {
    ...base,
    above,
    people: yield* People,
    companions: yield* CompanionViewService,
    boards: yield* BoardsService,
    issues: yield* IssuesService,
    comments: yield* CommentsService,
    runs: yield* RunViews,
    mentions: yield* MentionViewRepository,
  };
});

// The Ctx as a service, for the features that work with every part of the service.
export const ctxLayer = Layer.effect(DocketCtx, contextOf);

// The services that read the Ctx whole (the board and issue views), keep files or sync with Linear, made over it.
export function viewsOf(ctx: Ctx, store: FileStore, linear: LinearDeps) {
  const layer = Layer.mergeAll(
    BoardReadService.layer,
    IssueReadService.layer,
    FilesService.layer(linear).pipe(Layer.provide(FilesRepository.layer(store))),
    LinearService.layer.pipe(Layer.provide(Layer.succeed(LinearAccess, linear))),
  ).pipe(Layer.provide(Layer.mergeAll(Layer.succeed(DocketCtx, ctx), Layer.succeed(Docket, ctx))));
  return Effect.runSync(
    Effect.all({
      boards: BoardReadService,
      issues: IssueReadService,
      files: FilesService,
      linear: LinearService,
    }).pipe(Effect.provide(layer)),
  );
}

// Docket's MCP server for the agents' chats, over the Ctx; its sessions live as long as the service made here.
export function mcpOf(ctx: Ctx): DocketMcpApi {
  const layer = DocketMcpService.layer.pipe(Layer.provide(Layer.succeed(DocketCtx, ctx)));
  return Effect.runSync(Effect.service(DocketMcpService).pipe(Effect.provide(layer)));
}
