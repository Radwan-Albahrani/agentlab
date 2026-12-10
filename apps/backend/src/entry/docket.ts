// The Docket service: its database and changes feed, its queue and worker, its links to the agents, and its HTTP app
// for the hub.
import { ChangesFeed, record, serveFeed, type Allowed, type FeedApi } from '@agentlab/platform/changes';
import { ClusterFile } from '@agentlab/platform/cluster';
import { runMain } from '@agentlab/platform/io/main';
import { every } from '@agentlab/platform/io/time';
import { fromHost, keyBytes, type Trust } from '@agentlab/platform/auth';
import { CallError, invoke } from '@agentlab/core';
import { docket } from '@agentlab/core/docket';
import { notify } from '@agentlab/core/docket-notify';
import { jobs } from '@agentlab/core/jobs';
import { serve, useContracts } from '@agentlab/platform/rpc/fastify';
import { Effect, Fiber, Layer, ManagedRuntime } from 'effect';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { readFileSync } from 'node:fs';
import { Database, MIGRATIONS } from '@/core/database.ts';
import { DocketBase, type DocketBaseApi } from '@/core/docket-base.ts';
import { DocketQueue, type JobInfo, type Workers } from '@/core/docket-queue.ts';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { Transaction } from '@/core/transaction.ts';
import { DispatchData } from '@/core/utils/docket-jobs.ts';
import { DocketCtx, DocketError, guarded, type Above, type Ctx } from '@/entry/docket/ctx.ts';
import { agentsOf, canRead, need } from '@/entry/docket/legacy/boards.ts';
import { acted, issueFor, log } from '@/entry/docket/legacy/issues.ts';
import { syncOf } from '@/entry/docket/legacy/run.ts';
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
  BoardsLayer,
  BoardsService,
  type PersonWho,
} from '@/features/boards/index.ts';
import { CommentsController, CommentsEditService, CommentsLayer, CommentsService } from '@/features/comments/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import { catalogue, DocketMcpMcp, DocketMcpService } from '@/features/docket-mcp/index.ts';
import { FilesConfig, FilesController, FilesLayer, FilesService } from '@/features/files/index.ts';
import { InboxNoticesController, InboxNoticesService } from '@/features/inbox/index.ts';
import {
  IssuesBoardReadController,
  IssuesBoardReadService,
  IssuesController,
  IssuesEditService,
  IssuesLayer,
  IssuesReadService,
  IssuesRepository,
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
import { PeopleController, PeopleService, PeopleViewerController } from '@/features/people/index.ts';
import {
  RunsController,
  RunsViewService,
  archived,
  assigned,
  callMissed,
  callSent,
  closed,
  followRuns,
  isRunning,
  mergeOkRan,
  moved,
  pickUp,
  pushLinear,
  resumeOf,
  runOf,
  runsOf,
  scheduleQueued,
  slotsAhead,
  startWhy,
  stopRun,
  stuckRan,
  textOf,
  unblocked,
  waitingOnAll,
  waitsOn,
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

// What the features reach in one above them: the notices through their service, the runs' rules as they are.
const aboveOf = (notices: InboxNoticesService['Service']): Above => ({
  addNotice: (ctx, n) => Effect.runPromise(notices.addNotice(n, ctx.jobs)),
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
    Effect.runPromise(notices.tellClosed(issue, board, from, to, by, ctx.jobs)),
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
  | DocketBase
  | PeopleService
  | PeopleController
  | PeopleViewerController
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
  const shared = Layer.mergeAll(Transaction.layer, outside, edge).pipe(
    Layer.provideMerge(Layer.mergeAll(DocketBase.layer(base), Layer.succeed(Database, base.db))),
  );
  // each feature is built over the ones below it: the agents' MCP server and the links over the mentions and the inbox,
  // over the people, companions and runs, over comments, over issues, over boards
  const features = Layer.mergeAll(
    PeopleController.layer,
    PeopleViewerController.layer,
    InboxNoticesController.layer,
    RunsController.layer,
    FilesLayer,
    LinearLayer,
    AgentLinkCallsService.layer,
    AgentLinkController.layer,
    AgentLinkService.layer.pipe(Layer.provide(Layer.succeed(AgentLinkOptions, link ?? { secrets: '' }))),
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(DocketMcpMcp.layer, DocketMcpService.layer)),
    Layer.provideMerge(MentionViewLayer),
    Layer.provideMerge(InboxNoticesService.layer),
    Layer.provideMerge(Layer.mergeAll(PeopleService.layer, CompanionsViewService.layer, RunsViewService.layer)),
    Layer.provideMerge(CommentsLayer),
    Layer.provideMerge(IssuesLayer),
    Layer.provideMerge(BoardsLayer),
    Layer.provideMerge(shared),
  );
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

  // the run
  services.runsController.routes(app, viewer, (who, message, issue) => acted(ctx, who, message, issue), issueFor);

  services.inboxNoticesController.routes(app, viewer);
  serve(app, docket.retryJob, async (i, req) =>
    guarded(async () => {
      const who = viewer(req);
      const { issue } = issueFor(ctx, who, i.issue, 'read');
      const job = await ctx.jobs.find(i.job);
      if (job?.issue !== issue.id || job.view.state !== 'failed') {
        throw new DocketError('No failed job by that id on this issue.', 404);
      }
      await retryFor(who, job);
      return acted(ctx, who, 'Trying it again.', ctx.issues.get(issue.id));
    }),
  );

  // The jobs API every stack serves, scoped: a person sees the jobs about issues they can read, calls to their own
  // agents and notices to them; they dismiss calls to their agents and notices to them.
  const sees = (who: PersonWho, job: JobInfo): boolean => {
    if (job.person === who.email || agentsOf(ctx, who.email).includes(job.agent)) return true;
    const issue = job.issue ? ctx.issues.find(job.issue) : undefined;
    return issue !== undefined && canRead(ctx, who, issue);
  };
  // A failed job is on its issue and counted for its agent's owner, and no row says it went: the feed is told.
  const jobChanged = (job: JobInfo): void => {
    if (job.issue) record(ctx.db.$client, 'issue', job.issue);
    if (job.agent) record(ctx.db.$client, 'jobs', job.agent);
  };
  // Who sends a failed job again: a call to an agent only its owner (it may carry their decision, such as a merge's
  // yes), a notice only whom it is for, a Linear change whoever may change the issue.
  const retryFor = async (who: PersonWho, job: JobInfo): Promise<void> => {
    if (job.agent) {
      if (!agentsOf(ctx, who.email).includes(job.agent)) {
        throw new DocketError(`Only ${job.agent}’s owner sends its calls again.`, 403);
      }
    } else if (job.person) {
      if (job.person !== who.email) throw new DocketError('Only whom it is for sends it again.', 403);
    } else {
      const issue = job.issue ? ctx.issues.find(job.issue) : undefined;
      if (!issue) throw new DocketError(`No job ${job.view.id}.`, 404);
      need(ctx, who, issue, 'work');
    }
    if (job.view.state !== 'failed') throw new DocketError('Only a failed job can be retried.', 409);
    const call = job.view.name === 'dispatch' ? DispatchData.safeParse(job.data) : undefined;
    if (call?.success) {
      const again = services.agentLinkCalls.retrying(call.data);
      await Effect.runPromise(Effect.mapError(again, (e) => new DocketError(e.message, e.status)));
    }
    if (!(await ctx.jobs.retry(job.view.id))) throw new DocketError('Only a failed job can be retried.', 409);
    jobChanged(job);
  };
  serve(app, jobs.list, async (i, req) =>
    guarded(async () => {
      const who = viewer(req);
      const all = await ctx.jobs.list(i.state);
      return { jobs: all.filter((j) => sees(who, j) && (!i.queue || j.view.queue === i.queue)).map((j) => j.view) };
    }),
  );
  serve(app, jobs.retry, async (i, req) =>
    guarded(async () => {
      const who = viewer(req);
      const job = await ctx.jobs.find(i.id);
      if (!job || !sees(who, job)) throw new DocketError(`No job ${i.id}.`, 404);
      await retryFor(who, job);
      return { ok: true as const };
    }),
  );
  serve(app, jobs.dismiss, async (i, req) =>
    guarded(async () => {
      const who = viewer(req);
      const job = await ctx.jobs.find(i.id);
      if (!job || !sees(who, job)) throw new DocketError(`No job ${i.id}.`, 404);
      if (job.person !== who.email && !agentsOf(ctx, who.email).includes(job.agent)) {
        throw new DocketError('Only whom it is for dismisses it.', 403);
      }
      if (!(await ctx.jobs.dismiss(i.id))) throw new DocketError('Only a failed job can be dismissed.', 409);
      jobChanged(job);
      return { ok: true as const };
    }),
  );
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
  return {
    call: async (d) => {
      await callAgent(ctx, links, d);
      callSent(ctx, d);
    },
    unreached: (d, reason) => Effect.runPromise(ctx.services.agentLinkCalls.unreached(d, reason)),
    missed: (d, why) => {
      callMissed(ctx, d, why);
    },
    mergeOk: (runId, by) => mergeOkRan(ctx, runId, by),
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
      stuckRan(ctx, runId);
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
  const base = { db, now: Date.now, cluster: () => cluster.get(), jobs: queue.jobs, log };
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
  const runsFollowed = runtime.runFork(followRuns(ctx));
  yield* scheduleQueued(ctx);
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
