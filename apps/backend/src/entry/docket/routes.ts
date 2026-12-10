// People's routes (contracts' `docket`), reached only through the hub: each request's viewer comes from the gate's
// proof, checked here, never from a parameter; every call is scoped to the boards they are on.
import { record } from '@agentlab/platform/changes';
import { docket } from '@agentlab/core/docket';
import { jobs } from '@agentlab/core/jobs';
import { serve } from '@agentlab/platform/rpc/fastify';
import type { Trust } from '@agentlab/platform/auth';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { DocketError, guarded, type Ctx } from '@/entry/docket/ctx.ts';
import type { JobInfo } from '@/entry/docket/base.ts';
import { viewerOf } from '@/entry/docket/viewer.ts';
import { retrying } from '@/features/agent-link/index.ts';
import type { PersonWho } from '@/features/boards/index.ts';
import { catalogue } from '@/features/docket-mcp/index.ts';
import { PeopleController } from '@/features/people/index.ts';
import { NoticesController } from '@/features/inbox/index.ts';
import { RunsController } from '@/features/runs/index.ts';
import { agentsOf, canRead, need } from './legacy/boards.ts';
import { acted, issueFor } from './legacy/issues.ts';
import { DispatchData } from './defs.ts';

export interface RouteDeps {
  trust: () => Trust;
}

export function registerRoutes(app: FastifyInstance, ctx: Ctx, deps: RouteDeps): void {
  const viewer = (req: FastifyRequest) => viewerOf(ctx, deps, req);
  const { services } = ctx;
  // the features' routes
  services.boardReadController.routes(app, viewer, catalogue);
  services.boardsController.routes(app, viewer);
  new PeopleController(ctx.people, viewer).register(app);
  services.linearController.routes(app, viewer);
  services.filesController.routes(app, viewer);
  services.issuesController.routes(app, viewer);
  services.commentsController.routes(app, viewer);

  // the run
  new RunsController(ctx, viewer, (who, message, issue) => acted(ctx, who, message, issue), issueFor).register(app);

  new NoticesController(ctx, viewer).register(app);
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
