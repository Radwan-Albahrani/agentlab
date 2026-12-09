// The watches feature: the owner's PR watches, a pull request followed to production and checked there. The agent's Accounts
// app runs them (WatchesService over runs.db's rows, the steps in utils/engine.ts as jobs, each change through a machine)
// and answers the hub and the agent's `watch` command (WatchesController); a companion carries the notices to the chat the
// watch was asked from and starts one from `watch <PR>` there (utils/chat-command.ts).
export {
  watchChecks,
  watchClaims,
  watchApprovals,
  watchHits,
  watchNotices,
  watchReads,
  watchRepos,
  watches,
} from './schema.ts';
export { watchSignins, watchTools } from './schema.ts';
export { type ClaimContext } from './claim.machine.ts';
export { type FixContext } from './fix.machine.ts';
export { type SigninContext } from './signin.machine.ts';
export { type WatchContext } from './watch.machine.ts';
export { Command } from './cli.ts';
export { WatchesController } from './controller.ts';
export { WatchesRepository, type WaitingNotice } from './repository.ts';
export { WatchesService, type Started } from './service.ts';
export * as watchEngine from './utils/engine.ts';
export * as watchChat from './utils/chat-command.ts';
export { type WatchDeps } from './utils/engine.ts';
export { accountsWatch, type WatchCalls } from './utils/command.ts';
export { type Pending, type WatchChats } from './utils/chats.ts';
export { WatchHost } from './utils/host.ts';
export { McpPool, specOf } from './utils/mcp-pool.ts';
export { bullJobs, LOOK, WATCH, WATCH_DEFS, watchWorkers } from './utils/watch-jobs.ts';
export { type Ask, type CheckOut, type Claim, type Plan, type RepoConfig, type Shown } from './utils/spec.ts';
