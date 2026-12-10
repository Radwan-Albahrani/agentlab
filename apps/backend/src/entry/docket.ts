// The Docket service: its database and changes feed, its queue and worker, its links to the agents, and its HTTP app
// for the hub.
import { ChangesFeed, serveFeed, type Allowed, type FeedApi } from '@agentlab/platform/changes';
import { ClusterFile } from '@agentlab/platform/cluster';
import { runMain } from '@agentlab/platform/io/main';
import { every } from '@agentlab/platform/io/time';
import { fromHost, keyBytes, type Trust } from '@agentlab/platform/auth';
import { CallError, invoke } from '@agentlab/core';
import { notify } from '@agentlab/core/docket-notify';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { Effect, Fiber, Layer, ManagedRuntime } from 'effect';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import { Database, MIGRATIONS } from '@/core/database.ts';
import { DocketBase, type DocketBaseApi } from '@/core/docket-base.ts';
import { DocketJobs, HeldJobs } from '@/core/docket-jobs.ts';
import { DocketQueue, effectJobs, type Workers } from '@/core/docket-queue.ts';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { Transaction } from '@/core/transaction.ts';
import type { DispatchData } from '@/core/utils/docket-jobs.ts';
import { DocketCtx, type Above, type Ctx } from '@/entry/docket/ctx.ts';
import { log } from '@/entry/docket/legacy/issues.ts';
import { go, goAsync, syncOf } from '@/entry/docket/legacy/run.ts';
import { Outside } from '@/entry/docket/outside.ts';
import {
  AgentLinkCallsService,
  AgentLinkController,
  AgentLinkOptions,
  AgentLinkService,
  type LinkOptions,
  type LinksApi,
} from '@/features/agent-link/index.ts';
import {
  BoardsAccessService,
  BoardsController,
  BoardsEditService,
  BoardsGoneService,
  BoardsIssuesService,
  BoardsNoticesService,
  BoardsPeopleService,
  BoardsService,
  type BoardRow,
  type PersonWho,
} from '@/features/boards/index.ts';
import {
  CommentsController,
  CommentsEditService,
  CommentsMentionsService,
  CommentsNoticesService,
  CommentsService,
} from '@/features/comments/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import { catalogue, DocketMcpMcp, DocketMcpService } from '@/features/docket-mcp/index.ts';
import { FilesConfig, FilesController, FilesService } from '@/features/files/index.ts';
import { InboxNoticesController, InboxNoticesService, type NewNoticeInput } from '@/features/inbox/index.ts';
import {
  IssuesBoardReadController,
  IssuesBoardReadService,
  IssuesCommentsService,
  IssuesCompanionsService,
  IssuesController,
  IssuesEditService,
  IssuesMentionsService,
  IssuesNoticesService,
  IssuesReadService,
  IssuesRepository,
  IssuesService,
  type IssueRow,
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
import { PeopleController, PeopleService, PeopleViewerController } from '@/features/people/index.ts';
import {
  RunsApprovalService,
  RunsAskService,
  RunsBlockersService,
  RunsCallService,
  RunsCardService,
  RunsController,
  RunsCurrentService,
  RunsJobs,
  RunsDocketLayer,
  RunsJobsController,
  RunsMentionsService,
  RunsNoticesService,
  RunsPortsLayer,
  RunsReportService,
  RunsRequestsService,
  RunsStuckService,
  RunsViewService,
  type RunsServices,
} from '@/features/runs/index.ts';

const CLUSTER_CHECK_MS = 5000; // a new or removed agent is dialled or dropped this soon

// The service's settings, from its environment (agentctl renders them into the docket container).
export interface Env {
  port: number;
  db: string; // <DOCKET_DATA>/docket.db: <data>/docket mounted at /data
  files: string; // <DOCKET_DATA>/files: uploads and the Linear file cache
  secrets: string; // <data>/secrets/docket: links/<agent>.key, linear/<board>.key
  cluster: string; // cluster.json
  gateKey: string; // the gate's session.key: proofs are checked with it
  hub: string; // the hub on network agentlab-docket, for notify
  publishedOwner: string; // one-person clusters on a host port: no edge, so no identity headers
  // where the hub's published listener reaches Docket: its fixed address on network agentlab-docket, which only the
  // hub and Docket are on
  publishedAddress: string;
  publishedPort: number;
  allowNone: boolean; // auth.mode "none" answers only when explicitly allowed (local testing)
}

// What a listener trusts: only the published one takes a request without a sign-in as the published port's person.
export function trustOf(env: Env, key: Uint8Array | undefined, published: boolean): Trust {
  return { key, publishedOwner: published ? env.publishedOwner : '', allowNone: env.allowNone };
}

export function readEnv(env: Record<string, string | undefined> = process.env): Env {
  return {
    port: Number(env['DOCKET_PORT'] ?? 8080),
    db: `${env['DOCKET_DATA'] ?? '/data'}/docket.db`,
    files: `${env['DOCKET_DATA'] ?? '/data'}/files`,
    secrets: env['DOCKET_SECRETS'] ?? '/secrets',
    cluster: env['AGENTLAB_CLUSTER'] ?? '/etc/agentlab/cluster.json',
    gateKey: env['DOCKET_GATE_KEY'] ?? '/gate/session.key',
    hub: env['DOCKET_HUB'] ?? 'http://hub:8081', // the hub's internal port, where it hears Docket's notices
    publishedOwner: env['DOCKET_PUBLISHED_OWNER'] ?? '',
    publishedAddress: env['DOCKET_PUBLISHED_ADDRESS'] ?? '',
    publishedPort: Number(env['DOCKET_PUBLISHED_PORT'] ?? 8082),
    allowNone: env['DOCKET_ALLOW_NONE'] === '1',
  };
}

// What the parts not on Effect yet reach in the inbox: its notices through their service.
const aboveOf = (notices: InboxNoticesService['Service']): Above => ({
  addNotice: (ctx, n) => Effect.runPromise(notices.addNotice(n, ctx.jobs)),
  followers: (_ctx, issue) => Effect.runSync(notices.followers(issue)),
});

// Temporary: the notices over the inbox's service, which still takes the legacy context (made once the layers are
// built). A bulk change holds the notices' `notify` jobs for its commit as it does the others.
const noticesOf = (ctxOf: () => Ctx) =>
  Effect.gen(function* noticesOf() {
    const notices = yield* InboxNoticesService;
    // the legacy context, with `notify` held while a bulk change is
    const here = Effect.gen(function* here() {
      const held = yield* HeldJobs;
      const ctx = ctxOf();
      if (!held) return ctx;
      const hold = (d: Parameters<Ctx['jobs']['notify']>[0]) => {
        held.hold(effectJobs(ctx.jobs).notify(d));
        return Promise.resolve();
      };
      return { ...ctx, jobs: { ...ctx.jobs, notify: hold } };
    });
    return {
      addNotice: (n: NewNoticeInput) => Effect.flatMap(here, (ctx) => notices.addNotice(n, ctx.jobs)),
      tellClosed: (
        issue: IssueRow,
        board: BoardRow,
        from: { type: string } | undefined,
        to: { type: string },
        by: string,
      ) => Effect.flatMap(here, (ctx) => notices.tellClosed(issue, board, from, to, by, ctx.jobs)),
      followers: notices.followers,
    };
  });

// The ports that ask for notices: each is the inbox's, mapped.
const noticesPorts = (ctxOf: () => Ctx) =>
  Layer.mergeAll(
    Layer.effect(
      IssuesNoticesService,
      Effect.map(noticesOf(ctxOf), (n) => IssuesNoticesService.make({ tellClosed: n.tellClosed })),
    ),
    Layer.effect(RunsNoticesService, Effect.map(noticesOf(ctxOf), RunsNoticesService.make)),
    Layer.effect(
      BoardsNoticesService,
      Effect.map(noticesOf(ctxOf), (n) =>
        BoardsNoticesService.make({
          invited: (person, board, by) =>
            n.addNotice({ person, board, issue: null, kind: 'invite', by: `person:${by}` }),
        }),
      ),
    ),
    Layer.effect(
      CommentsNoticesService,
      Effect.map(noticesOf(ctxOf), (n) => CommentsNoticesService.make({ followers: n.followers, tell: n.addNotice })),
    ),
  );

// The issues' port to the companions: the companions' view methods.
const issuesCompanionsPort = Layer.effect(
  IssuesCompanionsService,
  Effect.map(CompanionsViewService, (c) =>
    IssuesCompanionsService.make({
      companionsOf: (agents) => c.companionsOf(agents),
      reposOf: (agents) => c.reposOf(agents),
      agentSets: (agents) => c.agentSets(agents),
    }),
  ),
);

// The issues' port to the comments: those services' methods.
const issuesCommentsPort = Layer.effect(
  IssuesCommentsService,
  Effect.map(CommentsService, (c) => IssuesCommentsService.make({ counts: c.counts, commentsOf: c.commentsOf })),
);

// Temporary: the ports to the mentions that the issues, the comments and the boards hold, resolved when used: the
// mentions' service is made over the comments' changes, which lean on the boards' changes, which lean on these ports.
// They go when the mentions no longer need the comments' changes, or the comments the boards'.
const mentionsPorts = (ctxOf: () => Ctx) =>
  Layer.mergeAll(
    Layer.succeed(
      IssuesMentionsService,
      IssuesMentionsService.make({
        mentionsOf: (issue) => Effect.suspend(() => ctxOf().services.mentionViews.mentionsOf(issue)),
      }),
    ),
    Layer.succeed(
      CommentsMentionsService,
      CommentsMentionsService.make({
        ask: (a) => Effect.suspend(() => Effect.asVoid(ctxOf().services.mentionViews.ask(a))),
        lastAsked: (issue, root, by) => Effect.suspend(() => ctxOf().services.mentionViews.lastAsked(issue, root, by)),
      }),
    ),
  );

// The runs' port to the mentions: that service's method.
const runsMentionsPort = Layer.effect(
  RunsMentionsService,
  Effect.map(MentionsViewService, (m) => RunsMentionsService.make({ retrying: m.retrying })),
);

// The boards' port to what a deleted board leaves (the mentions' runs resolved when used, as above).
const boardsGonePort = (ctxOf: () => Ctx) =>
  Layer.effect(
    BoardsGoneService,
    Effect.gen(function* gone() {
      const files = yield* FilesService;
      const keys = yield* LinearKeysService;
      return BoardsGoneService.make({
        dropMentions: (board) => Effect.suspend(() => ctxOf().services.mentionViews.dropOfBoard(board)),
        forget: (board) => Effect.andThen(files.forgetBoard(board), keys.dropKey(board)),
      });
    }),
  );

// The boards' port to the issues, made over the issues' services once those are built.
const boardsPeoplePort = Layer.effect(
  BoardsPeopleService,
  Effect.map(PeopleService, (p) => BoardsPeopleService.make({ inCluster: p.inCluster, person: p.person })),
);

const boardsIssuesPort = Layer.effect(
  BoardsIssuesService,
  Effect.gen(function* boardsIssues() {
    const issues = yield* IssuesService;
    const edit = yield* IssuesEditService;
    return BoardsIssuesService.make({
      keepKeys: issues.keepKeys,
      moveOrphaned: issues.moveOrphaned,
      dropAgentsOf: edit.dropAgentsOf,
      ofBoard: issues.ofBoard,
      dropRelations: issues.dropRelations,
    });
  }),
);

// What the service is given from outside its features: where the files are kept, where the Linear keys are kept, and
// Linear itself (LinearClient.layer; a fake in the tests).
export type Edge = FilesConfig | LinearKeysService | LinearClient;

// The edge as the service runs it: the files folder and the secrets folder, and the real Linear.
export const edgeOf = (files: string, secrets: string): Layer.Layer<Edge> =>
  Layer.mergeAll(FilesConfig.layer(files), LinearKeysService.layer(secrets), LinearClient.layer);

type Needs =
  | DocketBase
  | PeopleService
  | PeopleController
  | PeopleViewerController
  | InboxNoticesService
  | InboxNoticesController
  | CompanionsViewService
  | RunsViewService
  | RunsController
  | RunsJobsController
  | RunsJobs
  | RunsStuckService
  | RunsApprovalService
  | RunsAskService
  | RunsBlockersService
  | RunsCallService
  | RunsCardService
  | RunsCurrentService
  | RunsReportService
  | RunsRequestsService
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
  | MentionsViewService
  | AgentLinkCallsService;

// What the service serves beside its Ctx: the agents' MCP server and their links.
type Served = DocketMcpMcp | DocketMcpService | AgentLinkController | AgentLinkService;

// Everything the service's layer holds.
export type Docket = DocketCtx | Needs | Served;

const contextOf: Effect.Effect<Ctx, never, Needs> = Effect.gen(function* context() {
  const base = yield* DocketBase;
  const boards = yield* BoardsService;
  const access = yield* BoardsAccessService;
  const issues = yield* IssuesService;
  const comments = yield* CommentsService;
  const mentionViews = yield* MentionsViewService;
  const people = yield* PeopleService;
  const inboxNotices = yield* InboxNoticesService;
  const runsRules: RunsServices = {
    ask: yield* RunsAskService,
    approval: yield* RunsApprovalService,
    blockers: yield* RunsBlockersService,
    call: yield* RunsCallService,
    card: yield* RunsCardService,
    current: yield* RunsCurrentService,
    report: yield* RunsReportService,
    requests: yield* RunsRequestsService,
    stuck: yield* RunsStuckService,
  };
  return {
    ...base,
    above: aboveOf(inboxNotices),
    run: { sync: (use) => go(use(runsRules)), promise: (use) => goAsync(use(runsRules)) },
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
      peopleViewer: yield* PeopleViewerController,
      inboxNotices,
      inboxNoticesController: yield* InboxNoticesController,
      boardsController: yield* BoardsController,
      issuesController: yield* IssuesController,
      boardReadController: yield* IssuesBoardReadController,
      commentsController: yield* CommentsController,
      filesController: yield* FilesController,
      linearController: yield* LinearController,
      runsController: yield* RunsController,
      agentLinkCalls: yield* AgentLinkCallsService,
      runsJobsController: yield* RunsJobsController,
      runsJobs: yield* RunsJobs,
      runsStuck: yield* RunsStuckService,
      runsRules,
    },
    boards: syncOf(boards),
    access: syncOf(access),
    issues: syncOf(issues),
    comments: syncOf(comments),
    mentions: syncOf(mentionViews),
  };
});

// The Ctx as a service beside the features' services, made over the features below. The features reach the Ctx (and so
// each other, across the layers) through Outside, which resolves it when used. `link`: how the links to the agents dial.
export const docketOf = (base: DocketBaseApi, edge: Layer.Layer<Edge>, link?: LinkOptions): Layer.Layer<Docket> => {
  let made: Ctx | undefined;
  const outside = Outside.layer(() => {
    if (!made) throw new Error('the Docket context is used before it is made');
    return made;
  });
  const ctxOf = () => {
    if (!made) throw new Error('the Docket context is used before it is made');
    return made;
  };
  const shared = Layer.mergeAll(Transaction.layer, outside, edge, DocketJobs.layer(effectJobs(base.jobs))).pipe(
    Layer.provideMerge(Layer.mergeAll(DocketBase.layer(base), Layer.succeed(Database, base.db))),
  );
  // The features are built in the order they lean on each other, each step over the ones before it: the people, the
  // companions and the runs' view; the boards and the issues; the comments and the inbox; the ports the runs, the notices,
  // the comments and the mentions fill; what changes issues; the files; the boards' ports and what changes boards; what
  // changes comments; the mentions; then the routes and the rest.
  const people = Layer.mergeAll(PeopleService.layer, CompanionsViewService.layer, RunsViewService.layer).pipe(
    Layer.provideMerge(issuesCompanionsPort.pipe(Layer.provide(CompanionsViewService.layer))),
    Layer.provideMerge(shared),
  );
  const issues = Layer.mergeAll(BoardsService.layer, BoardsAccessService.layer, IssuesService.layer).pipe(
    Layer.provideMerge(people),
  );
  const comments = Layer.mergeAll(CommentsService.layer, InboxNoticesService.layer).pipe(Layer.provideMerge(issues));
  const lower = Layer.mergeAll(RunsPortsLayer, issuesCommentsPort, mentionsPorts(ctxOf)).pipe(
    Layer.provideMerge(noticesPorts(ctxOf)),
    Layer.provideMerge(comments),
  );
  const issueEdits = Layer.mergeAll(IssuesEditService.layer, IssuesReadService.layer).pipe(Layer.provideMerge(lower));
  const boardReads = IssuesBoardReadService.layer.pipe(Layer.provideMerge(issueEdits));
  const files = FilesService.layer.pipe(Layer.provideMerge(boardReads));
  const boardsEdit = BoardsEditService.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(boardsIssuesPort, boardsGonePort(ctxOf), boardsPeoplePort)),
    Layer.provideMerge(files),
  );
  const commentsEdit = CommentsEditService.layer.pipe(Layer.provideMerge(boardsEdit));
  const mentions = Layer.mergeAll(MentionViewLayer, runsMentionsPort.pipe(Layer.provide(MentionViewLayer))).pipe(
    Layer.provideMerge(commentsEdit),
  );
  const features = Layer.mergeAll(
    PeopleController.layer,
    PeopleViewerController.layer,
    InboxNoticesController.layer,
    BoardsController.layer,
    IssuesController.layer,
    IssuesBoardReadController.layer,
    CommentsController.layer,
    FilesController.layer,
    LinearLayer,
    RunsDocketLayer,
    AgentLinkCallsService.layer,
    AgentLinkController.layer,
    AgentLinkService.layer.pipe(Layer.provide(Layer.succeed(AgentLinkOptions, link ?? { secrets: '' }))),
  ).pipe(Layer.provideMerge(Layer.mergeAll(DocketMcpMcp.layer, DocketMcpService.layer)), Layer.provideMerge(mentions));
  const context = Effect.map(contextOf, (ctx) => {
    made = ctx;
    return ctx;
  });
  return Layer.effect(DocketCtx, context).pipe(Layer.provideMerge(features));
};

export interface RouteDeps {
  trust: () => Trust;
}

// People's routes (contracts' `docket`), reached only through the hub: each request's viewer comes from the gate's
// proof, checked here, never from a parameter; every call is scoped to the boards they are on.
function registerRoutes(app: FastifyInstance, ctx: Ctx, deps: RouteDeps): void {
  const viewer = (req: FastifyRequest): PersonWho => ctx.services.peopleViewer.viewerOf(deps.trust, req);
  const { services } = ctx;
  // the features' routes
  services.boardReadController.routes(app, viewer, catalogue);
  services.boardsController.routes(app, viewer);
  services.peopleController.routes(app, viewer);
  services.linearController.routes(app, viewer);
  services.filesController.routes(app, viewer);
  services.issuesController.routes(app, viewer);
  services.commentsController.routes(app, viewer);

  // the run and the jobs
  services.runsController.routes(app, viewer);
  services.runsJobsController.routes(app, viewer);

  services.inboxNoticesController.routes(app, viewer);
}

// `feed`: what changed, for the hub alone (the listener the hub reaches; never the published port's).
export function buildApp(
  ctx: Ctx,
  deps: RouteDeps,
  links?: LinksApi,
  feed?: { api: FeedApi; allowed: Allowed },
): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 1 << 20 });
  useContracts(app);
  app.get('/healthz', () => Promise.resolve({ ok: true, links: links?.states() ?? {} }));
  registerRoutes(app, ctx, deps);
  if (feed) serveFeed(app, feed.api, feed.allowed);
  return app;
}

// One call to an agent over its live link (none: unreachable, and the job tries again).
export async function callAgent(ctx: Ctx, links: LinksApi, d: DispatchData): Promise<void> {
  const agent = await Effect.runPromise(
    Effect.mapError(links.clientOf(d.agent), (error) => new CallError(0, error.message, '')),
  );
  switch (d.call) {
    case 'steer': {
      const { taken } = await agent.steer(d.input);
      if (taken) log(ctx, d.issue, 'steered', d.input.by, '', '', d.input.text.slice(0, 200));
      return;
    }
    case 'runMention':
      await agent.runMention(d.input);
      return;
    case 'startRun':
      await agent.startRun(d.input);
      return;
    case 'decide':
      await agent.decide(d.input);
      return;
    case 'stopRun':
      await agent.stopRun(d.input);
      return;
  }
}

// What each job does when it runs.
export function workers(ctx: Ctx, links: LinksApi, hub: string): Workers {
  const linear = ctx.services.linearJobs;
  const runs = ctx.services.runsJobs;
  return {
    call: async (d) => {
      await callAgent(ctx, links, d);
      await Effect.runPromise(runs.sent(d));
    },
    unreached: (d, reason) => Effect.runPromise(ctx.services.agentLinkCalls.unreached(d, reason)),
    missed: (d, why) => {
      go(runs.missed(d, why));
    },
    mergeOk: (runId, by) => Effect.runPromise(runs.mergeOk(runId, by)),
    notify: async (d) => {
      const unread = await Effect.runPromise(ctx.services.inboxNotices.unreadOf(d.person));
      await invoke(
        notify,
        { person: d.person, kind: d.kind, issue: d.issue, board: d.board, unread },
        { base: hub, timeoutMs: 15_000 },
      );
    },
    linearSync: (board) => Effect.runPromise(linear.sync(board)),
    linearPush: (board, issue) => Effect.runPromise(linear.push(board, issue)),
    linearImport: (board, last, progress) =>
      Effect.runPromise(linear.import(board, last, (done, total) => Effect.promise(() => progress(done, total)))),
    linearRepair: (board, progress) =>
      Effect.runPromise(linear.repair(board, (done, total) => Effect.promise(() => progress(done, total)))),
    linearResync: (board) => Effect.runPromise(linear.resync(board)),
    runStuck: (runId) => {
      go(runs.runStuck(runId));
    },
  };
}

function gateKey(path: string): Uint8Array | undefined {
  try {
    const bytes = keyBytes(readFileSync(path, 'utf8'));
    return bytes.length ? bytes : undefined;
  } catch {
    return undefined;
  }
}

const program = Effect.gen(function* docketProgram() {
  const log = yield* Log;
  const http = yield* Http;
  const env = readEnv();
  const cluster = new ClusterFile(env.cluster, (why) => {
    log.error(why);
  });
  const { db } = yield* Effect.acquireRelease(
    Database.make(env.db, MIGRATIONS.docket, Date.now(), IssuesRepository.databaseHooks()),
    ({ close }) => Effect.sync(close),
  );
  for (const o of yield* Database.orphans(db))
    log.warn(`a ${o.table} row (${o.rowid}) points at a missing ${o.parent}`);
  // the queue and its worker are closed with this scope, after what is stopped in the finalizer below
  const queue = yield* DocketQueue.make().pipe(Effect.provideService(Log, log), Effect.provideService(Database, db));
  const base = { db, now: Date.now, cluster: () => cluster.get(), jobs: queue.promised, log };
  // the changes feed and the features' services live as long as the service: closed by the finalizer below
  const link: LinkOptions = {
    secrets: env.secrets,
    onLive: (agent) => {
      Effect.runFork(
        queue.promote(agent).pipe(
          Effect.catchTag('QueueError', (error) =>
            Effect.sync(() => {
              log.warn(`promoting ${agent}'s calls failed:`, error.cause);
            }),
          ),
        ),
      );
    },
  };
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(ChangesFeed.layer(db.$client), docketOf(base, edgeOf(env.files, env.secrets), link)),
  );
  const feed = yield* Effect.promise(() => runtime.runPromise(Effect.service(ChangesFeed)));
  const ctx = yield* Effect.promise(() => runtime.runPromise(Effect.service(DocketCtx)));
  const links = yield* Effect.promise(() => runtime.runPromise(Effect.service(AgentLinkService)));
  yield* queue.work(workers(ctx, links, env.hub));
  const recovered = yield* queue.recover;
  if (recovered.length) log.info(`stopped by a restart, back in line: ${recovered.join(', ')}`);
  const { linear } = ctx.services;
  for (const board of yield* linear.syncedBoards()) yield* Effect.promise(() => ctx.jobs.linearSchedule(board, true));
  for (const board of yield* linear.unrepairedBoards()) yield* Effect.promise(() => ctx.jobs.linearRepair(board));
  links.sync(ctx.cluster());
  const watch = every(CLUSTER_CHECK_MS, () => {
    links.sync(ctx.cluster());
  });
  const runsFollowed = runtime.runFork(ctx.services.runsStuck.follow);
  yield* ctx.services.runsStuck.scheduleQueued;
  const hubHost = new URL(env.hub).hostname;
  const app = buildApp(ctx, { trust: () => trustOf(env, gateKey(env.gateKey), false) }, links, {
    api: feed,
    allowed: (req) => fromHost(req.socket.remoteAddress, hubHost),
  });
  // bound to its own address on the hub's network alone: no agent's network or companion reaches it
  const published =
    env.publishedOwner && env.publishedAddress
      ? buildApp(ctx, { trust: () => trustOf(env, gateKey(env.gateKey), true) }, links)
      : null;
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      watch.cancel();
      await Effect.runPromise(Fiber.interrupt(runsFollowed));
      await runtime.dispose();
      links.stop();
      await published?.close();
      await app.close();
    }),
  );
  yield* http.serve(app, { host: '0.0.0.0', port: env.port });
  log.info(`listening on ${env.port}`);
  if (published) {
    yield* http.serve(published, { host: env.publishedAddress, port: env.publishedPort });
    log.info(`the published port's requests on ${env.publishedAddress}:${env.publishedPort}`);
  } else if (env.publishedOwner)
    log.error('DOCKET_PUBLISHED_OWNER is set without DOCKET_PUBLISHED_ADDRESS: not listening for it');
  return yield* Effect.never;
});

if (import.meta.main) {
  runMain(Effect.scoped(program).pipe(Effect.provide(Layer.mergeAll(Log.layer('docket'), Http.layer))));
}
