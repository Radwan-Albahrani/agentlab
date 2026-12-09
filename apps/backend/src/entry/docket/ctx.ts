// What every part of the service works with: its base (database, clock, cluster, jobs, log) and the features' services.
import { hubUrls } from '@agentlab/platform/cluster';
import { refuse } from '@agentlab/platform/rpc/fastify';
import type { GrantOffer } from '@agentlab/core/docket';
import { Context } from 'effect';
import type { BoardsApi } from '../../features/boards/index.ts';
import type { CommentsApi, commentsOf } from '../../features/comments/index.ts';
import type { CompanionViewApi } from '../../features/companions/index.ts';
import type { IssuesApi, keepKeys, moveOrphaned } from '../../features/issues/index.ts';
import type { askCompanion, MentionsStore, mentionsOf } from '../../features/mentions/docket/index.ts';
import type { PeopleApi } from '../../features/people/index.ts';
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
  RunsApi,
  slotsAhead,
  startWhy,
  stopRun,
  textOf,
  unblocked,
  waitingOnAll,
  waitsOn,
} from '../../features/runs/docket/index.ts';
import type { addNotice, followers, tellClosed } from '../../docket/inbox.ts';
import type { DocketBase } from './base.ts';

// What a feature calls in one above it (a run's rules, a notice, a thread): handed over here so that no feature imports
// one above it. Each is the function it stands for.
export interface Above {
  addNotice: typeof addNotice;
  askCompanion: typeof askCompanion;
  archived: typeof archived;
  assigned: typeof assigned;
  closed: typeof closed;
  commentsOf: typeof commentsOf;
  followers: typeof followers;
  isRunning: typeof isRunning;
  keepKeys: typeof keepKeys;
  mentionsOf: typeof mentionsOf;
  moved: typeof moved;
  moveOrphaned: typeof moveOrphaned;
  pickUp: typeof pickUp;
  pushLinear: typeof pushLinear;
  resumeOf: typeof resumeOf;
  runOf: typeof runOf;
  runsOf: typeof runsOf;
  slotsAhead: typeof slotsAhead;
  startWhy: typeof startWhy;
  stopRun: typeof stopRun;
  tellClosed: typeof tellClosed;
  textOf: typeof textOf;
  unblocked: typeof unblocked;
  waitingOnAll: typeof waitingOnAll;
  waitsOn: typeof waitsOn;
}

export interface Ctx extends DocketBase {
  above: Above;
  people: PeopleApi;
  companions: CompanionViewApi;
  boards: BoardsApi;
  issues: IssuesApi;
  comments: CommentsApi;
  runs: RunsApi;
  mentions: MentionsStore;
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
