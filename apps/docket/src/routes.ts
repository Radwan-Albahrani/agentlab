// People's routes (contracts' `docket`), reached only through the hub: each request's viewer comes from the gate's
// proof, checked here, never from a parameter; every call is scoped to the boards they are on.
import { record } from '@agentlab/platform/changes';
import { docket, docketFiles, UPLOAD_MAX } from '@agentlab/core/docket';
import { jobs } from '@agentlab/core/jobs';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import type { Trust } from '@agentlab/platform/auth';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { agentsOf, boardFor, canRead, need, type IssueRow, type PersonWho } from './access.ts';
import { comment, deleteComment, editComment, react, resolveThread, shareComment } from './comments.ts';
import { DocketError, type Ctx } from './ctx.ts';
import { deleteBoard } from './delete.ts';
import type { JobInfo } from './docket.ts';
import { BoardsController } from './features/boards/index.ts';
import { attachment, fileHeaders, linearFile, upload, type FileStore, type Served } from './files.ts';
import { dismissNotice, inbox, markNotice, needs, readInbox } from './inbox.ts';
import { DispatchData } from './jobs/defs.ts';
import { acted } from './acted.ts';
import { guarded, unchanged } from './utils/http.ts';
import { viewerOf } from './utils/viewer.ts';
import { dropAgentsOf, findIssue, get, IssuesController, issueFor } from './features/issues/index.ts';
import type { LinearDeps } from './linear/sync.ts';
import { importBoard, importStates, setKey, setSettings, teamsFor } from './linear/sync.ts';
import { catalogue } from './mcp/tools.ts';
import { moveIssues } from './move.ts';
import { PeopleController } from './features/people/index.ts';
import { decide, dismissResume, pickUp, resume, resumesOf, start, stop, undo } from './runs.ts';
import { boardsView, boardView, closedPage, issueView, toolsView } from './shown.ts';
import { retrying } from './unreached.ts';

export interface RouteDeps {
  trust: () => Trust;
  linear: LinearDeps;
  files: FileStore;
}

export function registerRoutes(app: FastifyInstance, ctx: Ctx, deps: RouteDeps): void {
  // reads
  serve(app, docket.boards, async (_i, req) => guarded(() => boardsView(ctx, viewerOf(ctx, deps, req))));
  serve(app, docket.board, async (i, req, reply) =>
    guarded(async () => {
      const view = await boardView(ctx, viewerOf(ctx, deps, req), i.board);
      void reply.header('etag', `W/"${view.version}"`);
      if (unchanged(req.headers['if-none-match'], view.version)) return reply.code(304).send() as never;
      return view;
    }),
  );
  serve(app, docket.closed, async (i, req) =>
    guarded(() => closedPage(ctx, viewerOf(ctx, deps, req), i.board, i.before)),
  );
  serve(app, docket.issue, async (i, req) => guarded(() => issueView(ctx, viewerOf(ctx, deps, req), i.ref)));
  serve(app, docket.inbox, async (_i, req) => guarded(() => inbox(ctx, viewerOf(ctx, deps, req).email)));
  serve(app, docket.needs, async (_i, req) =>
    guarded(async () => {
      const email = viewerOf(ctx, deps, req).email;
      return { ...(await needs(ctx, email)), resumes: resumesOf(ctx, agentsOf(ctx, email)) };
    }),
  );
  serve(app, docket.tools, async (_i, req) => guarded(() => toolsView(ctx, viewerOf(ctx, deps, req), catalogue())));

  // boards
  const viewer = (req: FastifyRequest) => viewerOf(ctx, deps, req);
  new BoardsController(ctx, viewer, {
    remove: (who, ref, confirm) => deleteBoard(ctx, deps, who, ref, confirm),
    pickUp: (board) => pickUp(ctx, board),
    dropAgents: (who, board, email) => dropAgentsOf(ctx, who, board, email),
  }).register(app);
  new PeopleController(ctx.people, (req) => viewerOf(ctx, deps, req)).register(app);

  // files: raw routes, bytes in and out (contracts' `docketFiles`)
  const queryOf = <S extends z.ZodType>(schema: S, req: FastifyRequest): z.output<S> => {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) throw refuse(400, z.prettifyError(parsed.error));
    return parsed.data;
  };
  const sendFile = (reply: FastifyReply, f: Served) =>
    reply.code(200).headers(fileHeaders(f)).send(Buffer.from(f.bytes));
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  app.get(docketFiles.linear.path, async (req, reply) => {
    const who = viewerOf(ctx, deps, req);
    const i = queryOf(docketFiles.linear.input, req);
    return sendFile(reply, await guarded(() => linearFile(ctx, deps.files, deps.linear, who, i.board, i.url)));
  });
  app.get(docketFiles.attachment.path, async (req, reply) => {
    const who = viewerOf(ctx, deps, req);
    const i = queryOf(docketFiles.attachment.input, req);
    return sendFile(reply, await guarded(() => attachment(ctx, deps.files, who, i.id)));
  });
  app.post(docketFiles.upload.path, { bodyLimit: UPLOAD_MAX }, async (req) => {
    const who = viewerOf(ctx, deps, req);
    const i = queryOf(docketFiles.upload.input, req);
    if (!Buffer.isBuffer(req.body)) throw refuse(415, 'Send the file’s bytes as the body.');
    const body = req.body;
    return docketFiles.upload.output.parse(
      await guarded(() => upload(ctx, deps.files, deps.linear, who, i, new Uint8Array(body))),
    );
  });

  // Linear
  serve(app, docket.linearKey, async (i, req) =>
    guarded(async () => ({
      message: await setKey(ctx, deps.linear, viewerOf(ctx, deps, req), i.board, i.key),
      issue: null,
    })),
  );
  serve(app, docket.linearSettings, async (i, req) =>
    guarded(async () => ({
      message: await setSettings(ctx, deps.linear, viewerOf(ctx, deps, req), i.board, i),
      issue: null,
    })),
  );
  serve(app, docket.linearStates, async (i, req) =>
    guarded(async () => {
      const message = await importStates(ctx, deps.linear, viewerOf(ctx, deps, req), i.board);
      await ctx.jobs.linearRepair(boardFor(ctx, viewerOf(ctx, deps, req), i.board, 'owner').id); // each in its state
      return { message, issue: null };
    }),
  );
  serve(app, docket.linearResync, async (i, req) =>
    guarded(async () => {
      const board = boardFor(ctx, viewerOf(ctx, deps, req), i.board, 'owner');
      if (!board.linear.on) throw new DocketError('Turn the Linear sync on first.');
      await ctx.jobs.linearRepair(board.id);
      return { message: 'Re-syncing every issue with Linear.', issue: null };
    }),
  );
  serve(app, docket.linearTeams, async (i, req) =>
    guarded(async () => {
      viewerOf(ctx, deps, req);
      const teams = await teamsFor(deps.linear, i.key);
      return { teams: teams.map((t) => ({ id: t.id, key: t.key, name: t.name, issues: t.issues ?? 0 })) };
    }),
  );
  serve(app, docket.linearImport, async (i, req) =>
    guarded(async () => {
      const { board, job } = await importBoard(ctx, deps.linear, viewerOf(ctx, deps, req), i);
      return { message: `Made ${board.key}; its issues are on their way from Linear.`, board: board.key, job };
    }),
  );
  serve(app, docket.linearImportJob, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      const job = await ctx.jobs.find(i.job);
      if (job?.view.name !== 'linear-import' || job.person !== who.email) throw new DocketError('No such import.', 404);
      return { job: job.view };
    }),
  );

  // issues
  new IssuesController(ctx, viewer, (who, message, issue) => acted(ctx, who, message, issue)).register(app);
  serve(app, docket.moveIssues, async (i, req) =>
    guarded(async () => {
      const results = await moveIssues(ctx, viewerOf(ctx, deps, req), i.issues, i.board);
      const n = results.filter((r) => r.moved).length;
      const left = results.length - n;
      return {
        message: `Moved ${n} issue${n === 1 ? '' : 's'}${left ? `; ${left} stayed` : ''}.`,
        results,
      };
    }),
  );

  // comments
  serve(app, docket.comment, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      const out = await comment(ctx, who, i.issue, i.body, i.parent ?? '', i.id);
      return acted(
        ctx,
        who,
        out.asked.length ? `Asked ${out.asked.join(', ')}.` : 'Commented.',
        get(ctx, out.comment.issue),
      );
    }),
  );
  serve(app, docket.editComment, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(ctx, who, 'Saved.', await editComment(ctx, who, i.comment, i.body));
    }),
  );
  serve(app, docket.deleteComment, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(ctx, who, 'Comment deleted.', await deleteComment(ctx, who, i.comment));
    }),
  );
  serve(app, docket.react, async (i, req) =>
    guarded(() => {
      const who = viewerOf(ctx, deps, req);
      const row = react(ctx, who, i.comment, i.emoji);
      return acted(ctx, who, '', get(ctx, row.issue));
    }),
  );
  serve(app, docket.resolveThread, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      const { issue } = await resolveThread(ctx, who, i.comment, i.resolved);
      return acted(ctx, who, i.resolved ? 'Resolved.' : 'Opened again.', issue);
    }),
  );
  serve(app, docket.shareComment, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      const issue = await shareComment(ctx, who, i.comment);
      return acted(ctx, who, 'It goes to Linear, naming who wrote it.', issue);
    }),
  );

  // the run
  const run =
    (fn: (who: PersonWho, issue: IssueRow, input: { yes?: boolean; text?: string }) => Promise<string>) =>
    async (i: { issue: string; yes?: boolean; text?: string }, req: FastifyRequest) =>
      guarded(async () => {
        const who = viewerOf(ctx, deps, req);
        const { issue } = issueFor(ctx, who, i.issue, 'read');
        const message = await fn(who, issue, i);
        return acted(ctx, who, message, issue);
      });
  serve(
    app,
    docket.start,
    run((who, issue) => start(ctx, who, issue, need(ctx, who, issue, 'work'))),
  );
  serve(
    app,
    docket.stop,
    run((who, issue) => stop(ctx, who, issue)),
  );
  serve(
    app,
    docket.resume,
    run((who, issue) => resume(ctx, who, issue, need(ctx, who, issue, 'work'))),
  );
  serve(
    app,
    docket.dismissResume,
    run((who, issue) => Promise.resolve(dismissResume(ctx, who, issue))),
  );
  serve(
    app,
    docket.decide,
    run((who, issue, i) => decide(ctx, who, issue, need(ctx, who, issue, 'read'), i.yes === true, i.text ?? '')),
  );
  serve(
    app,
    docket.undo,
    run((who, issue) => undo(ctx, who, issue)),
  );

  serve(app, docket.readInbox, async (i, req) =>
    guarded(() => {
      const who = viewerOf(ctx, deps, req);
      const issue = i.issue ? findIssue(ctx, i.issue) : undefined;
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
      return acted(ctx, who, 'Trying it again.', get(ctx, issue.id));
    }),
  );

  // The jobs API every stack serves, scoped: a person sees the jobs about issues they can read, calls to their own
  // agents and notices to them; they dismiss calls to their agents and notices to them.
  const sees = (who: PersonWho, job: JobInfo): boolean => {
    if (job.person === who.email || agentsOf(ctx, who.email).includes(job.agent)) return true;
    const issue = job.issue ? findIssue(ctx, job.issue) : undefined;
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
      const issue = job.issue ? findIssue(ctx, job.issue) : undefined;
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
