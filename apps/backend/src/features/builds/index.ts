// Shared builds: finished files (an APK, a binary) one agent hands in and another finds by a hash of the source. The
// `shared-build` command, the Accounts app's side of it, and Docket's store.
import { Layer } from 'effect';
import { BuildsController } from './controller.ts';
import { BuildsDocketController } from './docket.controller.ts';
import { BuildsService } from './service.ts';

// Docket's side needs the Docket base, the shared database, its transactions, the runner and BuildsOptions.
export const BuildsDocketLayer = BuildsDocketController.layer.pipe(Layer.provideMerge(BuildsService.layer));
// The Accounts app's side needs the agent's context, the runner and BuildsLink.
export const BuildsAgentLayer = BuildsController.layer;

export { BuildsAgentService } from './agent.service.ts';
export { BuildsCli, type BuildsRun } from './cli.ts';
export { BuildsController } from './controller.ts';
export { BuildsDocketController } from './docket.controller.ts';
export { BuildsFailed, BuildsRefused } from './errors.ts';
export { BuildsService } from './service.ts';
export { builds, buildClaims } from './schema.ts';
// build runs, the watcher's side (run.service.ts, run-host.service.ts) and the agent's (run-ask.service.ts)
export { BuildsRunService } from './run.service.ts';
export { BuildsHostService } from './run-host.service.ts';
export { BuildsAskService, type RunsRun } from './run-ask.service.ts';
export { RUNS_COMMANDS, RUNS_USAGE } from './utils/run-args.ts';
export { buildRunJob, settled, type BuildRunData, type RunEnv } from './utils/run-job.ts';
export { BUILDS_QUEUE } from '@agentlab/core/build-runs';
export { EXIT as BUILDS_EXIT, USAGE as BUILDS_USAGE } from './utils/command.ts';
export { BuildsLink } from './utils/link.ts';
export { BuildsOptions, type BuildsSettings } from './utils/options.ts';
