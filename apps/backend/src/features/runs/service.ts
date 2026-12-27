// What this agent does for a Docket run: the owner's actions the Docket service sends (start, stop, an answer, a
// comment), the reconciler's look at a run, and the drain of what its moves owe. Each is one wide event, and what
// reaches T3, GitHub and the Docket link goes through the services of layer.ts.
import { Context, Effect, Layer } from 'effect';
import type { DocketError, NotWaiting, T3Unreachable } from './errors.ts';
import { unit, type Services } from './utils/services.ts';
import { RunsRepository } from './repository.ts';
import { drain, pendingRuns } from './utils/effects.ts';
import { startFollowed, type Followed } from './utils/followed.ts';
import { lookAt, type RunLook } from './utils/look.ts';
import { cardOf, loadedOf } from './utils/moves.ts';
import {
  decide,
  fail,
  follow,
  letGo,
  passOn,
  reportResumables,
  startRun,
  steer,
  stopRun,
} from './utils/owner-events.ts';
import type { Lane } from './utils/owed.ts';
import type { Decision, Dispatch } from './utils/pipeline.ts';
import { tick } from './utils/reconcile.ts';
import { reviewOf, type ReviewedPr } from './utils/review.ts';

export class RunsService extends Context.Service<
  RunsService,
  {
    // a run to start, or start again after it was stopped or failed; true: a followed run that goes on again
    readonly start: (dispatch: Dispatch) => Effect.Effect<boolean>;
    readonly decide: (decision: Decision) => Effect.Effect<void, NotWaiting>;
    // `closes`: nothing is left to do, and why: its card says so and is canceled
    readonly stop: (runId: string, by: string, closes?: string) => Effect.Effect<void>;
    // the owner's comment reaches the run's work chat; whether it took it
    readonly steer: (runId: string, text: string, comment?: string) => Effect.Effect<boolean>;
    readonly fail: (runId: string, why: string) => Effect.Effect<void>;
    // one look at the run; when to look again (ms from now)
    readonly tick: (runId: string) => Effect.Effect<number | undefined>;
    // its effects in a lane that are due, in order; when the next is due (epoch ms)
    readonly drain: (runId: string, lane: Lane) => Effect.Effect<number | undefined>;
    // the newest over run of each issue tells Docket what it can be resumed to
    readonly reportResumables: Effect.Effect<void, T3Unreachable>;
    // the runs and lanes with effects pending (a restart left them)
    readonly pending: Effect.Effect<{ runId: string; lane: Lane }[]>;
    // the runs that are not over (a restart left them without their jobs)
    readonly going: Effect.Effect<string[]>;
    // a run this agent starts and follows itself, with an issue of its own on the owner's board
    readonly startFollowed: (run: Followed) => Effect.Effect<void>;
    // a followed run's ask that whoever follows it can't answer: the owner is asked it on the card
    readonly passOn: (runId: string, text: string) => Effect.Effect<void>;
    // its follower is done with it: its asks reach its card from now (`text`: in their words), until they take it back
    readonly letGo: (runId: string, text: string) => Effect.Effect<void>;
    readonly follow: (runId: string) => Effect.Effect<void>;
    // the run as whoever follows it reads it; undefined: no such run
    readonly look: (runId: string) => Effect.Effect<RunLook | undefined>;
    // the brief of the agent's own review of a PR no run made, its verdict to land in `box`/review.json
    readonly reviewOf: (
      pr: ReviewedPr,
      about: { identifier: string; title: string },
      box: string,
    ) => Effect.Effect<string>;
    // the run's issue, for people reading its jobs
    readonly card: (runId: string) => Effect.Effect<{ card: string; cardUrl: string }>;
  }
>()('agentlab/runs/RunsService', {
  make: Effect.gen(function* make() {
    const services = yield* Effect.context<Services>();
    const repo = yield* RunsRepository;
    const given = <A, E extends DocketError>(
      action: string,
      fields: Parameters<typeof unit>[1],
      program: Effect.Effect<A, E, Services>,
    ) => Effect.provideContext(unit(action, fields, program), services);
    const of = (runId: string) => ({ run: { id: runId } });
    return {
      start: (dispatch) => given('start', of(dispatch.runId), startRun(dispatch)),
      decide: (decision) => given('decide', of(decision.runId), decide(decision)),
      stop: (runId, by, closes) => given('stop', of(runId), stopRun(runId, by, closes)),
      steer: (runId, text, comment) => given('steer', of(runId), steer(runId, text, comment)),
      fail: (runId, why) => given('fail', of(runId), fail(runId, why)),
      tick: (runId) => given('tick', of(runId), tick(runId)),
      drain: (runId, lane) => given('effects', { ...of(runId), effect: { lane } }, drain(runId, lane)),
      reportResumables: given('resumables', {}, reportResumables()),
      pending: Effect.provideContext(pendingRuns(), services),
      going: repo.going(),
      startFollowed: (f) => given('start_followed', { run: { id: f.runId } }, startFollowed(f)),
      passOn: (runId, text) => given('pass_on', { run: { id: runId } }, passOn(runId, text)),
      letGo: (runId, text) => given('let_go', { run: { id: runId } }, letGo(runId, text)),
      follow: (runId) => given('follow', { run: { id: runId } }, follow(runId)),
      look: (runId) => Effect.map(repo.row(runId), (row) => row && lookAt(loadedOf(row))),
      reviewOf: (pr, about, box) => Effect.provideContext(reviewOf(pr, about, box), services),
      card: (runId) => Effect.map(repo.row(runId), cardOf),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
