// People's routes (contracts' `docket`), reached only through the hub: each request's viewer comes from the gate's
// proof, checked here, never from a parameter; every call is scoped to the boards they are on.
import { record } from '@agentlab/platform/changes';
import { docket } from '@agentlab/core/docket';
import { jobs } from '@agentlab/core/jobs';
import { serve } from '@agentlab/platform/rpc/fastify';
import type { Trust } from '@agentlab/platform/auth';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DocketError, guarded, type Ctx } from '../entry/docket/ctx.ts';
import type { JobInfo } from '../entry/docket/base.ts';
import { viewerOf } from '../entry/docket/viewer.ts';
import { retrying } from '../features/agent-link/index.ts';
import { agentsOf, BoardsController, canRead, deleteBoard, need, type PersonWho } from '../features/boards/index.ts';
import { CommentsController } from '../features/comments/index.ts';
import { FilesController, type FileStore } from '../features/files/index.ts';
import { acted, dropAgentsOf, IssuesController, issueFor } from '../features/issues/index.ts';
import { LinearSyncController, LinearSyncService, dropKey, type LinearDeps } from '../features/linear-sync/index.ts';
import { PeopleController } from '../features/people/index.ts';
import { pickUp, resumesOf, RunsController } from '../features/runs/docket/index.ts';
import { dismissNotice, inbox, markNotice, needs, readInbox } from './inbox.ts';
import { DispatchData } from './jobs/defs.ts';
import { catalogue } from './mcp/tools.ts';
import { viewsOf } from './services.ts';

export interface RouteDeps {
  trust: () => Trust;
  linear: LinearDeps;
  files: FileStore;
}

export function registerRoutes(app: FastifyInstance, ctx: Ctx, deps: RouteDeps): void {
  const views = viewsOf(ctx, deps.files, deps.linear);
  // reads
  serve(app, docket.inbox, async (_i, req) => guarded(() => inbox(ctx, viewerOf(ctx, deps, req).email)));
  serve(app, docket.needs, async (_i, req) =>
    guarded(async () => {
      const email = viewerOf(ctx, deps, req).email;
      return { ...(await needs(ctx, email)), resumes: resumesOf(ctx, agentsOf(ctx, email)) };
    }),
  );
  serve(app, docket.tools, async (_i, req) => guarded(() => views.boards.tools(viewerOf(ctx, deps, req), catalogue())));

  // boards
  const viewer = (req: FastifyRequest) => viewerOf(ctx, deps, req);
  new BoardsController(ctx, views.boards, viewer, {
    remove: (who, ref, confirm) =>
      deleteBoard(
        ctx,
        (id) => {
          views.files.forgetBoard(id);
          dropKey(deps.linear, id);
        },
        who,
        ref,
        confirm,
      ),
    pickUp: (board) => pickUp(ctx, board),
    dropAgents: (who, board, email) => dropAgentsOf(ctx, who, board, email),
  }).register(app);
  new PeopleController(ctx.people, (req) => viewerOf(ctx, deps, req)).register(app);
  new LinearSyncController(new LinearSyncService(ctx, deps.linear), viewer).register(app);

  new FilesController(views.files, viewer).register(app);
  new IssuesController(ctx, views.issues, viewer).register(app);
  new CommentsController(ctx, viewer).register(app);

  // the run
  new RunsController(ctx, viewer, (who, message, issue) => acted(ctx, who, message, issue), issueFor).register(app);

  serve(app, docket.readInbox, async (i, req) =>
    guarded(() => {
      const who = viewerOf(ctx, deps, req);
      const issue = i.issue ? ctx.issues.find(i.issue) : undefined;
      // an issue named but gone (deleted, or a page open from before) reads nothing, never the whole inbox
      if (!i.issue || issue) readInbox(ctx, who.email, issue?.id);
      return { message: '', issue: null };
    }),
  );
  serve(app, docket.markNotice, async (i, req) =>
    guarded(() => {
      if (!markNotice(ctx, viewerOf(ctx, deps, req).email, i.notice, i.read)) {
        throw new DocketError('No such notice in your inbox.', 404);
      }
      return { message: i.read ? 'Marked read' : 'Marked unread', issue: null };
    }),
  );
  serve(app, docket.dismissNotice, async (i, req) =>
    guarded(() => {
      if (!dismissNotice(ctx, viewerOf(ctx, deps, req).email, i.notice)) {
        throw new DocketError('No such notice in your inbox.', 404);
      }
      return { message: 'Dismissed', issue: null };
    }),
  );
  serve(app, docket.retryJob, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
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
    if (call?.success) retrying(ctx, call.data);
    if (!(await ctx.jobs.retry(job.view.id))) throw new DocketError('Only a failed job can be retried.', 409);
    jobChanged(job);
  };
  serve(app, jobs.list, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      const all = await ctx.jobs.list(i.state);
      return { jobs: all.filter((j) => sees(who, j) && (!i.queue || j.view.queue === i.queue)).map((j) => j.view) };
    }),
  );
  serve(app, jobs.retry, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      const job = await ctx.jobs.find(i.id);
      if (!job || !sees(who, job)) throw new DocketError(`No job ${i.id}.`, 404);
      await retryFor(who, job);
      return { ok: true as const };
    }),
  );
  serve(app, jobs.dismiss, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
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
