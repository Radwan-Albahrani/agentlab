// The runs feature: a Docket pipeline run in its two places. In the agent (Accounts) it is the one owner of the run: runs.db's
// runs and the effects its moves owe, the machine, the owner's events, the reconciler that follows its chats and the drain
// of what it owes. In Docket it is what the agent last reported (run_view) with what Docket asked of it (run_requests)
// shown over it, the card pipeline's rules around them and the owner's actions.
import { Layer } from 'effect';
import { RunsController } from './controller.ts';
import { RunsFolderService } from './folder.service.ts';
import { RunsService } from './service.ts';
import { RunsViewService } from './view.service.ts';

export { effects, runs } from './schema.ts';
export {
  RunsRepository,
  type EffectRow,
  type NewEffect,
  type NewRun,
  type RunRecord,
  type RunSummary,
} from './repository.ts';
export { RunsService } from './service.ts';
export { cardOf } from './utils/moves.ts';
export { again, schedule } from './utils/schedule.ts';
export { NotWaiting, RunMissing, type DocketError } from './errors.ts';
export {
  Deps,
  GitHub,
  Jobs,
  Link,
  liveLayer,
  run,
  storageLayer,
  type DocketLink,
  type GitHubCli,
  type RunJobs,
  type Services,
} from './utils/services.ts';
export { stageOf, type PipelineEvent, type PipelineSnapshot } from './machine.ts';
export { resumeToOf, stopOf } from './utils/over.ts';
export { CI_WAITS, HALT_RETRY_S, PICKUP_S, type Dispatch, type Facts, type PipelineDeps } from './utils/pipeline.ts';
export { runStagesLayer } from './utils/stages.ts';
export { docketEffects, docketTick, LANE_WORDS, pipelineStall, pipelineStep } from './utils/defs.ts';
export { RunsController } from './controller.ts';
export { RunsFolderService } from './folder.service.ts';
export { RunsViewRepository, type RequestRow } from './view.repository.ts';
export { RunsViewService, type NewRequest, type RunViewsApi } from './view.service.ts';
export { closed, waitingOn, waitingOnAll } from './utils/blockers.ts';
export { isRunning, runOf, runsOf } from './utils/current.ts';
export { pushLinear } from './utils/follow.ts';
export { sameWords, startWhy, textOf } from './utils/approval.ts';
export {
  archived,
  assigned,
  nextWaiting,
  pickUp,
  released,
  slotsAhead,
  stopRun,
  unblocked,
} from './utils/card-pipeline.ts';
export {
  decide,
  dismissResume,
  mergeOkRan,
  moved,
  resume,
  resumeOf,
  resumesOf,
  start,
  stop,
  undo,
  waitsOn,
} from './utils/owner-asks.ts';
export { report } from './utils/report.ts';
export { requestMissed as callMissed, requestSent as callSent } from './utils/requests.ts';
export type { RunRow } from './utils/rows.ts';
export { followRuns, scheduleQueued, scheduleStuck, stuckRan } from './utils/stuck.ts';
export { retrying, unreached, type RunCall } from './utils/unreached.ts';
export {
  REQUEST_CAUSES,
  REQUEST_KINDS,
  REQUEST_STATES,
  runRequests,
  runView,
  type RequestPayload,
  type RunAsk,
  type RunHalt,
  type RunPr,
} from './view.schema.ts';

export const RunsLayer = Layer.mergeAll(
  RunsService.layer,
  RunsViewService.layer,
  RunsController.layer,
  RunsFolderService.layer,
);
