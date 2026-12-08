// People's routes (contracts' `docket`), reached only through the hub: each request's viewer comes from the gate's
// proof, checked here, never from a parameter; every call is scoped to the boards they are on.
import { record } from '@agentlab/platform/changes';
import { docket, docketFiles, UPLOAD_MAX } from '@agentlab/core/docket';
import { jobs } from '@agentlab/core/jobs';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { identify, type Trust } from '@agentlab/platform/auth';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { agentsOf, boardFor, canRead, need, type IssueRow, type PersonWho } from './access.ts';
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
} from './boards.ts';
import { comment, deleteComment, editComment, react, resolveThread, shareComment } from './comments.ts';
import { DocketError, type Ctx, type JobInfo } from './ctx.ts';
import { deleteBoard } from './delete.ts';
import { attachment, fileHeaders, linearFile, upload, type FileStore, type Served } from './files.ts';
import { dismissNotice, inbox, markNotice, needs, readInbox } from './inbox.ts';
import { DispatchData } from './jobs/defs.ts';
import {
  addLink,
  archivedOf,
  archiveIssue,
  bulk,
  createIssue,
  dropAgentsOf,
  editIssue,
  findIssue,
  get,
  issueFor,
  moveIssue,
  relate,
  removeLink,
  searchText,
  setSubscribed,
  unarchiveIssue,
  unrelate,
} from './issues.ts';
import type { LinearDeps } from './linear/sync.ts';
import { importBoard, importStates, setKey, setSettings, teamsFor } from './linear/sync.ts';
import { catalogue } from './mcp/tools.ts';
import { moveIssues } from './move.ts';
import { setHandle } from './people.ts';
import { decide, dismissResume, pickUp, resume, resumesOf, start, stop, undo } from './runs.ts';
import { boardsView, boardView, card, closedPage, issueView, toolsView } from './shown.ts';
import { retrying } from './unreached.ts';

export interface RouteDeps {
  trust: () => Trust;
  linear: LinearDeps;
  files: FileStore;
}

function viewerOf(ctx: Ctx, deps: RouteDeps, req: FastifyRequest): PersonWho {
  const header = (name: string): string | undefined => {
    const v = req.headers[name];
    return Array.isArray(v) ? v[0] : v;
  };
  const found = identify(ctx.cluster(), header, deps.trust());
  if (!found.ok) throw refuse(401, found.why);
  if (!found.viewer.email || found.viewer.email === 'local') throw refuse(403, 'Docket is for the cluster’s people.');
  return { kind: 'person', email: found.viewer.email, admin: found.viewer.admin };
}

// Whether an If-None-Match names this version (weak or strong, alone or in a list).
function unchanged(asked: string | undefined, version: string): boolean {
  if (!asked) return false;
  return asked.split(',').some((tag) => tag.trim().replace(/^W\//, '') === `"${version}"` || tag.trim() === '*');
}

async function guarded<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof DocketError) throw refuse(error.status, error.message, error.offer);
    throw error;
  }
}

export function registerRoutes(app: FastifyInstance, ctx: Ctx, deps: RouteDeps): void {
  const acted = (who: PersonWho, message: string, issue: IssueRow | null) => {
    if (!issue) return { message, issue: null };
    const fresh = get(ctx, issue.id);
    const board = need(ctx, who, fresh, 'read');
    return { message, issue: card(ctx, fresh, board, who.email) };
  };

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
  serve(app, docket.search, async (i, req) =>
    guarded(() => ({ ids: searchText(ctx, boardFor(ctx, viewerOf(ctx, deps, req), i.board, 'viewer'), i.q) })),
  );
  serve(app, docket.inbox, async (_i, req) => guarded(() => inbox(ctx, viewerOf(ctx, deps, req).email)));
  serve(app, docket.needs, async (_i, req) =>
    guarded(async () => {
      const email = viewerOf(ctx, deps, req).email;
      return { ...(await needs(ctx, email)), resumes: resumesOf(ctx, agentsOf(ctx, email)) };
    }),
  );
  serve(app, docket.tools, async (_i, req) => guarded(() => toolsView(ctx, viewerOf(ctx, deps, req), catalogue())));

  // boards
  serve(app, docket.createBoard, async (i, req) =>
    guarded(() => {
      const who = viewerOf(ctx, deps, req);
      const board = createBoard(ctx, who, i.kind, i.key, i.name);
      return { message: `Made ${board.key}.`, issue: null };
    }),
  );
  serve(app, docket.editBoard, async (i, req) =>
    guarded(() => {
      editBoard(ctx, viewerOf(ctx, deps, req), i.board, i);
      return { message: 'Saved.', issue: null };
    }),
  );
  serve(app, docket.archiveBoard, async (i, req) =>
    guarded(() => {
      archiveBoard(ctx, viewerOf(ctx, deps, req), i.board);
      return { message: 'Board archived.', issue: null };
    }),
  );
  serve(app, docket.restoreBoard, async (i, req) =>
    guarded(() => {
      const board = restoreBoard(ctx, viewerOf(ctx, deps, req), i.board);
      return { message: `${board.name} is back.`, issue: null };
    }),
  );
  serve(app, docket.deleteBoard, async (i, req) =>
    guarded(async () => {
      const board = await deleteBoard(ctx, deps, viewerOf(ctx, deps, req), i.board, i.confirm);
      return { message: `Deleted ${board.name}.`, issue: null };
    }),
  );
  serve(app, docket.setMember, async (i, req) =>
    guarded(async () => {
      await setMember(ctx, viewerOf(ctx, deps, req), i.board, i.email, i.role);
      return { message: 'Saved.', issue: null };
    }),
  );
  serve(app, docket.removeMember, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      await dropAgentsOf(ctx, who, removeMember(ctx, who, i.board, i.email), i.email.trim().toLowerCase());
      return { message: 'Removed.', issue: null };
    }),
  );
  serve(app, docket.answerInvite, async (i, req) =>
    guarded(async () => ({
      message: await answerInvite(ctx, viewerOf(ctx, deps, req), i.board, i.email, i.accept, i.role),
      issue: null,
    })),
  );
  serve(app, docket.setGrant, async (i, req) =>
    guarded(() => ({ message: setGrant(ctx, viewerOf(ctx, deps, req), i.board, i.agent, i.level), issue: null })),
  );
  serve(app, docket.setStatuses, async (i, req) =>
    guarded(() => {
      setStatuses(ctx, viewerOf(ctx, deps, req), i.board, i.statuses);
      return { message: 'Statuses saved.', issue: null };
    }),
  );
  serve(app, docket.setLabels, async (i, req) =>
    guarded(() => {
      setLabels(ctx, viewerOf(ctx, deps, req), i.board, i.labels);
      return { message: 'Labels saved.', issue: null };
    }),
  );
  serve(app, docket.setProjects, async (i, req) =>
    guarded(() => {
      setProjects(ctx, viewerOf(ctx, deps, req), i.board, i.projects);
      return { message: 'Projects saved.', issue: null };
    }),
  );
  serve(app, docket.saveView, async (i, req) =>
    guarded(() => ({
      message: `Saved the view ${saveView(ctx, viewerOf(ctx, deps, req), i.board, i.view)}.`,
      issue: null,
    })),
  );
  serve(app, docket.deleteView, async (i, req) =>
    guarded(() => {
      deleteView(ctx, viewerOf(ctx, deps, req), i.board, i.view);
      return { message: 'View removed.', issue: null };
    }),
  );
  serve(app, docket.setPipeline, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      setPipeline(ctx, who, i.board, i.pipeline);
      await pickUp(ctx, boardFor(ctx, who, i.board, 'owner').id);
      return { message: 'Saved.', issue: null };
    }),
  );
  serve(app, docket.setHandle, async (i, req) =>
    guarded(() => {
      const me = setHandle(ctx, viewerOf(ctx, deps, req).email, i.handle, i.name);
      return { message: `You are @${me.handle}.`, issue: null };
    }),
  );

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
  serve(app, docket.createIssue, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      const board = boardFor(ctx, who, i.board, 'member');
      const made = await createIssue(ctx, who, board, i);
      return acted(who, `Made ${board.key}-${made.number}.`, made);
    }),
  );
  serve(app, docket.editIssue, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(who, 'Saved.', await editIssue(ctx, who, i.issue, i));
    }),
  );
  serve(app, docket.moveIssue, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(who, 'Moved.', await moveIssue(ctx, who, i.issue, i.status, i.before));
    }),
  );
  serve(app, docket.bulk, async (i, req) =>
    guarded(async () => {
      const out = await bulk(ctx, viewerOf(ctx, deps, req), i.issues, i.values);
      return { message: `Changed ${out.length} issue${out.length === 1 ? '' : 's'}.`, issue: null };
    }),
  );
  serve(app, docket.relate, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(who, 'Related.', await relate(ctx, who, i.issue, i.type, i.to));
    }),
  );
  serve(app, docket.unrelate, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(who, 'Removed.', await unrelate(ctx, who, i.issue, i.relation));
    }),
  );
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
  serve(app, docket.addLink, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(who, 'Linked.', await addLink(ctx, who, i.issue, i.url, i.title));
    }),
  );
  serve(app, docket.removeLink, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(who, 'Removed.', await removeLink(ctx, who, i.issue, i.link));
    }),
  );
  serve(app, docket.archiveIssue, async (i, req) =>
    guarded(async () => {
      await archiveIssue(ctx, viewerOf(ctx, deps, req), i.issue);
      return { message: 'Archived.', issue: null };
    }),
  );
  serve(app, docket.unarchiveIssue, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(who, 'Back on the board.', await unarchiveIssue(ctx, who, i.issue));
    }),
  );
  serve(app, docket.archived, async (i, req) =>
    guarded(() => ({ issues: archivedOf(ctx, boardFor(ctx, viewerOf(ctx, deps, req), i.board, 'viewer')) })),
  );
  serve(app, docket.subscribe, async (i, req) =>
    guarded(() => {
      const who = viewerOf(ctx, deps, req);
      return acted(who, i.on ? 'You follow it.' : 'You no longer follow it.', setSubscribed(ctx, who, i.issue, i.on));
    }),
  );

  // comments
  serve(app, docket.comment, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      const out = await comment(ctx, who, i.issue, i.body, i.parent ?? '', i.id);
      return acted(
        who,
        out.asked.length ? `Asked ${out.asked.join(', ')}.` : 'Commented.',
        get(ctx, out.comment.issue),
      );
    }),
  );
  serve(app, docket.editComment, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(who, 'Saved.', await editComment(ctx, who, i.comment, i.body));
    }),
  );
  serve(app, docket.deleteComment, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      return acted(who, 'Comment deleted.', await deleteComment(ctx, who, i.comment));
    }),
  );
  serve(app, docket.react, async (i, req) =>
    guarded(() => {
      const who = viewerOf(ctx, deps, req);
      const row = react(ctx, who, i.comment, i.emoji);
      return acted(who, '', get(ctx, row.issue));
    }),
  );
  serve(app, docket.resolveThread, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      const { issue } = await resolveThread(ctx, who, i.comment, i.resolved);
      return acted(who, i.resolved ? 'Resolved.' : 'Opened again.', issue);
    }),
  );
  serve(app, docket.shareComment, async (i, req) =>
    guarded(async () => {
      const who = viewerOf(ctx, deps, req);
      const issue = await shareComment(ctx, who, i.comment);
      return acted(who, 'It goes to Linear, naming who wrote it.', issue);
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
        return acted(who, message, issue);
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
      return acted(who, 'Trying it again.', get(ctx, issue.id));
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
