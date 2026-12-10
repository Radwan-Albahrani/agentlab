// The features shaped as Effect services, built once from what the app opened: runs.db, the agent queue, T3 and the
// models feature's files; the workspace from where it is; the runs' and mentions' services from the agent's wiring (the
// link, chats and queues they run on). The rest of the app reaches them through the shapes this gives.
import type { Queue } from 'bullmq';
import { Effect, Layer, type Context } from 'effect';
import { T3, type T3Client } from '@agentlab/t3';
import { AgentLinkAgentClient, AgentLinkEndpointController, type ToDocket } from '@/features/agent-link/index.ts';
import { AgentsController } from '@/features/agents/index.ts';
import { SettingsController } from '@/features/agent-settings/index.ts';
import {
  ChatsBridgeController,
  ChatsBridgeService,
  ChatsRuntimeController,
  ChatsRuntimeHost,
  ChatsService,
  ChatsTriageService,
  type Cancelled,
} from '@/features/chats/index.ts';
import { CodeIndexService } from '@/features/code-index/index.ts';
import { ConnectorsService } from '@/features/connectors/index.ts';
import { DocketMcpController, DocketMcpRegisterService } from '@/features/docket-mcp/index.ts';
import { PairingController } from '@/features/pairing/index.ts';
import { SignInsController, SignInsService } from '@/features/sign-ins/index.ts';
import { MentionHost, MentionsService, type MentionHostApi } from '@/features/mentions/index.ts';
import { ModelsController, ModelsFiles, ModelsNotes, ModelsService } from '@/features/models/index.ts';
import { ReviewsService, ReviewsRunService } from '@/features/reviews/index.ts';
import { liveLayer, runStagesLayer, RunsService, type PipelineDeps } from '@/features/runs/index.ts';
import { WaitsController, WaitsJobs, WaitsService } from '@/features/waits/index.ts';
import {
  WatchesController,
  WatchesFolderService,
  WatchesMcpClient,
  WatchesRepository,
  WatchesService,
  WatchHost,
  type Spec,
  type WatchDeps,
} from '@/features/watches/index.ts';
import { WorkspaceHost, WorkspaceService } from '@/features/workspace/index.ts';
import type { ShellRunner } from '@/core/shell.ts';
import { AgentCardLive } from '@/entry/accounts/card.ts';
import { AgentCtx, type Ctx } from '@/entry/accounts/ctx.ts';
import { Database, type Db } from '@/core/database.ts';
import { AgentQueue, IndexQueue } from '@/core/queue.ts';

export type ChatsShape = Context.Service.Shape<typeof ChatsService>;
export type WaitsShape = Context.Service.Shape<typeof WaitsService>;
export type ModelsShape = Context.Service.Shape<typeof ModelsService>;
export type WorkspaceShape = Context.Service.Shape<typeof WorkspaceService>;
export type RunsShape = Context.Service.Shape<typeof RunsService>;
export type MentionsShape = Context.Service.Shape<typeof MentionsService>;

export interface Features {
  chats: ChatsShape;
  waits: WaitsShape;
  waitsController: Context.Service.Shape<typeof WaitsController>;
  waitsJobs: Context.Service.Shape<typeof WaitsJobs>;
  models: ModelsShape;
  modelsController: Context.Service.Shape<typeof ModelsController>;
  reviews: Context.Service.Shape<typeof ReviewsService>;
  runReviews: Context.Service.Shape<typeof ReviewsRunService>;
}

// What the models feature reads and writes, and how the agent's notes are rewritten; none: it touches no file.
export interface ModelsEnv {
  models: string;
  agent: string;
  notes: string;
  refreshNotes: () => Promise<void>;
}

const NO_MODELS: ModelsEnv = { models: '', agent: '', notes: '', refreshNotes: () => Promise.resolve() };

export function featuresLayer(db: Db, agentQueue: Queue, t3: T3Client, models: ModelsEnv = NO_MODELS) {
  const modelsLayer = Layer.mergeAll(
    ModelsService.layer,
    ModelsController.layer.pipe(Layer.provide(ModelsService.layer)),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ModelsFiles, { models: models.models, agent: models.agent, notes: models.notes }),
        Layer.succeed(ModelsNotes, { refresh: Effect.promise(models.refreshNotes) }),
      ),
    ),
  );
  return Layer.mergeAll(
    ChatsService.layer,
    WaitsService.layer,
    WaitsController.layer,
    WaitsJobs.layer,
    ReviewsService.layer,
    ReviewsRunService.layer.pipe(Layer.provide(runStagesLayer)),
    modelsLayer,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(Layer.succeed(Database, db), Layer.succeed(AgentQueue, agentQueue), Layer.succeed(T3, t3)),
    ),
  );
}

export function featuresOf(db: Db, agentQueue: Queue, t3: T3Client, models?: ModelsEnv): Features {
  const services = Effect.gen(function* services() {
    return {
      chats: yield* ChatsService,
      waits: yield* WaitsService,
      waitsController: yield* WaitsController,
      waitsJobs: yield* WaitsJobs,
      models: yield* ModelsService,
      modelsController: yield* ModelsController,
      reviews: yield* ReviewsService,
      runReviews: yield* ReviewsRunService,
    };
  });
  return Effect.runSync(services.pipe(Effect.provide(featuresLayer(db, agentQueue, t3, models))));
}

// The agent's own settings, sign-ins, connectors, code index, pairing and card, built once from its Ctx and the code
// index queue (none: no index job is shown).
export interface AppFeatures {
  settings: Context.Service.Shape<typeof SettingsController>;
  pairing: Context.Service.Shape<typeof PairingController>;
  signIns: Context.Service.Shape<typeof SignInsService>;
  signInsController: Context.Service.Shape<typeof SignInsController>;
  connectors: Context.Service.Shape<typeof ConnectorsService>;
  codeIndex: Context.Service.Shape<typeof CodeIndexService>;
  agentsController: Context.Service.Shape<typeof AgentsController>;
  linkEndpoint: Context.Service.Shape<typeof AgentLinkEndpointController>;
  docketMcp: Context.Service.Shape<typeof DocketMcpRegisterService>;
  docketMcpController: Context.Service.Shape<typeof DocketMcpController>;
  chatsTriage: Context.Service.Shape<typeof ChatsTriageService>;
}

export function appFeaturesOf(ctx: Ctx, indexQueue?: Queue): AppFeatures {
  const services = Layer.mergeAll(
    SignInsService.layer,
    ConnectorsService.layer,
    CodeIndexService.layer,
    ChatsTriageService.layer,
  );
  const layer = Layer.mergeAll(
    SettingsController.layer,
    PairingController.layer,
    SignInsController.layer,
    AgentsController.layer,
    AgentLinkEndpointController.layer,
    DocketMcpController.layer,
    DocketMcpRegisterService.layer,
  ).pipe(
    Layer.provide(AgentCardLive),
    Layer.provideMerge(services),
    Layer.provide(Layer.mergeAll(Layer.succeed(AgentCtx, ctx), Layer.succeed(IndexQueue, indexQueue))),
  );
  const built = Effect.gen(function* built() {
    return {
      settings: yield* SettingsController,
      pairing: yield* PairingController,
      signIns: yield* SignInsService,
      signInsController: yield* SignInsController,
      connectors: yield* ConnectorsService,
      codeIndex: yield* CodeIndexService,
      agentsController: yield* AgentsController,
      linkEndpoint: yield* AgentLinkEndpointController,
      docketMcp: yield* DocketMcpRegisterService,
      docketMcpController: yield* DocketMcpController,
      chatsTriage: yield* ChatsTriageService,
    };
  });
  return Effect.runSync(built.pipe(Effect.provide(layer)));
}

// The agent's end of the Docket link; `onConnect` runs each time the service dials in.
export function agentLinkOf(ctx: Ctx, onConnect: (client: ToDocket) => Promise<void>) {
  const link = Effect.map(Effect.service(AgentLinkAgentClient), (client) => client.open(ctx, onConnect));
  return Effect.runSync(link.pipe(Effect.provide(AgentLinkAgentClient.layer)));
}

// The agent's workspace: the folder its repositories are cloned in, read through the shell.
export function workspaceOf(root: string, sh: ShellRunner): WorkspaceShape {
  const workspace = Effect.gen(function* workspace() {
    return yield* WorkspaceService;
  });
  return Effect.runSync(
    workspace.pipe(
      Effect.provide(WorkspaceService.layer.pipe(Layer.provide(Layer.succeed(WorkspaceHost, { root, sh })))),
    ),
  );
}

// What the agent does for a Docket run, on the services the run's deps give (the live ones, or a test's).
export function runsOf(d: PipelineDeps): RunsShape {
  const runs = Effect.gen(function* runs() {
    return yield* RunsService;
  });
  return Effect.runSync(runs.pipe(Effect.provide(RunsService.layer.pipe(Layer.provide(d.layer ?? liveLayer(d))))));
}

// What the watches read and write outside the process: runs.db's rows, the agent's files, the connectors' MCP pool.
export function watchPartsOf(db: Db, specFor: (server: string) => Spec | 'not_signed_in' | undefined) {
  const parts = Effect.gen(function* parts() {
    const repository = yield* WatchesRepository;
    const folders = yield* WatchesFolderService;
    const mcp = yield* WatchesMcpClient;
    return { repo: repository.store, files: folders.files, mcp: mcp.pool(specFor) };
  });
  const layer = Layer.mergeAll(WatchesRepository.layer, WatchesFolderService.layer, WatchesMcpClient.layer).pipe(
    Layer.provide(Database.layer(db)),
  );
  return Effect.runSync(parts.pipe(Effect.provide(layer)));
}

// The watches' service and routes, on what the agent runs them with (its context, runs.db, chats, T3, queue).
export function watchesOf(
  db: Db,
  d: WatchDeps,
): {
  service: Context.Service.Shape<typeof WatchesService>;
  controller: Context.Service.Shape<typeof WatchesController>;
} {
  const watches = Effect.gen(function* watches() {
    return { service: yield* WatchesService, controller: yield* WatchesController };
  });
  const layer = Layer.mergeAll(WatchesService.layer, WatchesController.layer).pipe(
    Layer.provide(Layer.mergeAll(Layer.succeed(WatchHost, d), Database.layer(db))),
  );
  return Effect.runSync(watches.pipe(Effect.provide(layer)));
}

// A companion's @mention runs, on runs.db and the agent's wiring.
export function mentionsOf(db: Db, host: MentionHostApi): MentionsShape {
  const mentions = Effect.gen(function* mentions() {
    return yield* MentionsService;
  });
  const layer = MentionsService.layer.pipe(
    Layer.provide(Layer.mergeAll(Layer.succeed(Database, db), Layer.succeed(MentionHost, host))),
  );
  return Effect.runSync(mentions.pipe(Effect.provide(layer)));
}

// The agent's HTTP side into its chats: its T3 for the owner's and a companion's key, and the companion bridge.
// `cancelled` says which runs of a chat the owner cancelled the restart of.
export function chatsRoutesOf(ctx: Ctx, cancelled: Cancelled) {
  const routes = Effect.gen(function* routes() {
    return {
      bridge: yield* ChatsBridgeController,
      runtime: yield* ChatsRuntimeController,
      rules: yield* ChatsBridgeService,
    };
  });
  const layer = Layer.mergeAll(
    ChatsBridgeController.layer,
    ChatsRuntimeController.layer,
    ChatsBridgeService.layer,
  ).pipe(Layer.provide(Layer.mergeAll(Layer.succeed(AgentCtx, ctx), Layer.succeed(ChatsRuntimeHost, { cancelled }))));
  return Effect.runSync(routes.pipe(Effect.provide(layer)));
}
