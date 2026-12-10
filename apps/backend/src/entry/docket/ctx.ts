// What every part of the service works with: its base (database, clock, cluster, jobs, log) and the features' services.
import { hubUrls } from '@agentlab/platform/cluster';
import { refuse } from '@agentlab/platform/rpc/fastify';
import type { GrantOffer } from '@agentlab/core/docket';
import { Context } from 'effect';
import type { AgentLinkCallsService } from '@/features/agent-link/index.ts';
import type {
  BoardsAccessService,
  BoardsController,
  BoardsEditService,
  BoardsService,
  BoardRow,
} from '@/features/boards/index.ts';
import type { CommentsController, CommentsEditService, CommentsService } from '@/features/comments/index.ts';
import type { CompanionViewApi } from '@/features/companions/index.ts';
import type { FilesController, FilesService } from '@/features/files/index.ts';
import type {
  IssuesBoardReadController,
  IssuesBoardReadService,
  IssuesController,
  IssuesEditService,
  IssuesReadService,
  IssuesService,
  IssueRow,
} from '@/features/issues/index.ts';
import type { LinearController, LinearJobs, LinearService } from '@/features/linear/index.ts';
import type { MentionsViewService } from '@/features/mentions/index.ts';
import type { PeopleController, PeopleService, PeopleViewerController } from '@/features/people/index.ts';
import type {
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
  RunsController,
  RunViewsApi,
  slotsAhead,
  startWhy,
  stopRun,
  textOf,
  unblocked,
  waitingOnAll,
  waitsOn,
} from '@/features/runs/index.ts';
import type { InboxNoticesController, InboxNoticesService, NewNoticeInput } from '@/features/inbox/index.ts';
import type { DocketBaseApi } from '@/core/docket-base.ts';
import type { Sync } from './legacy/run.ts';

// What a feature calls in one above it (a run's rules, a notice, a thread): handed over here so that no feature imports
// one above it. Each is the function it stands for.
export interface Above {
  addNotice: (ctx: Ctx, n: NewNoticeInput) => Promise<void>;
  archived: typeof archived;
  assigned: typeof assigned;
  closed: typeof closed;
  followers: (ctx: Ctx, issue: string) => string[];
  isRunning: typeof isRunning;
  moved: typeof moved;
  pickUp: typeof pickUp;
  pushLinear: typeof pushLinear;
  resumeOf: typeof resumeOf;
  runOf: typeof runOf;
  runsOf: typeof runsOf;
  slotsAhead: typeof slotsAhead;
  startWhy: typeof startWhy;
  stopRun: typeof stopRun;
  tellClosed: (
    ctx: Ctx,
    issue: IssueRow,
    board: BoardRow,
    from: { type: string } | undefined,
    to: { type: string },
    by: string,
  ) => Promise<void>;
  textOf: typeof textOf;
  unblocked: typeof unblocked;
  waitingOnAll: typeof waitingOnAll;
  waitsOn: typeof waitsOn;
}

// The converted features' services, as the Effects they are.
export interface Services {
  boards: BoardsService['Service'];
  boardsAccess: BoardsAccessService['Service'];
  boardsEdit: BoardsEditService['Service'];
  issues: IssuesService['Service'];
  issueEdit: IssuesEditService['Service'];
  issueRead: IssuesReadService['Service'];
  boardRead: IssuesBoardReadService['Service'];
  comments: CommentsService['Service'];
  commentsEdit: CommentsEditService['Service'];
  files: FilesService['Service'];
  linear: LinearService['Service'];
  linearJobs: LinearJobs['Service'];
  mentionViews: MentionsViewService['Service'];
  // the routes each feature serves
  people: PeopleService['Service'];
  peopleController: PeopleController['Service'];
  peopleViewer: PeopleViewerController['Service'];
  inboxNotices: InboxNoticesService['Service'];
  inboxNoticesController: InboxNoticesController['Service'];
  boardsController: BoardsController['Service'];
  issuesController: IssuesController['Service'];
  boardReadController: IssuesBoardReadController['Service'];
  commentsController: CommentsController['Service'];
  filesController: FilesController['Service'];
  linearController: LinearController['Service'];
  runsController: RunsController['Service'];
  agentLinkCalls: AgentLinkCallsService['Service'];
}

// What the parts that are not on Effect yet work with: the base, their own sides and, for each converted feature that
// reads at once, its reads as plain calls (`boards`, `access`, `issues`, `comments`) beside the services themselves.
export interface Ctx extends DocketBaseApi {
  above: Above;
  people: Sync<PeopleService['Service']>;
  companions: CompanionViewApi;
  runs: RunViewsApi;
  services: Services;
  boards: Sync<BoardsService['Service']>;
  access: Sync<BoardsAccessService['Service']>;
  issues: Sync<IssuesService['Service']>;
  comments: Sync<CommentsService['Service']>;
  mentions: Sync<MentionsViewService['Service']>;
}

// The Ctx as a service, for the features that work with every part of the service (files, the board and issue reads).
export class DocketCtx extends Context.Service<DocketCtx, Ctx>()('docket/Ctx') {}

// A change Docket refuses, with what to tell the person and, when one tap clears it, what to offer them; status 404
// also hides whether the thing exists.
export class DocketError extends Error {
  readonly status: number;
  readonly offer: GrantOffer | undefined;

  constructor(message: string, status = 400, offer?: GrantOffer) {
    super(message);
    this.name = 'DocketError';
    this.status = status;
    this.offer = offer;
  }
}

// A DocketError as the refusal people see.
export async function guarded<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof DocketError) throw refuse(error.status, error.message, error.offer);
    throw error;
  }
}

// A hub page as people reach it: its published port on the short tailnet name, else hub_domain over HTTPS.
export function hubLink(ctx: Ctx, path: string): string {
  return `${hubUrls(ctx.cluster()).url}${path}`;
}
