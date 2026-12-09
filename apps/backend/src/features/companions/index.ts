// The companions feature: the owner's companions (Leafy and others) on every side of the cluster. Accounts keeps their
// records, the hub shows and edits them, the host's watcher acts on the requests an agent files for their bots, the
// companion process keeps its settings in its companion.db, Docket knows them as mentionable people, and the agent
// runs the `companion` command. The routing rules and notices of a companion are the routing-rules feature's.
export { CompanionInvalid, UnknownSetting } from './errors.ts';
export { CompanionApi, HubAsk, type AskBox } from './asks.client.ts';
export { Command } from './cli.ts';
export { HubCompanions, type HubCompanionsApi, type HubCompanionsOptions } from './hub.service.ts';
export { CompanionReader } from './reader.repository.ts';
export { accountsRecords, AccountsRecords } from './records.client.ts';
export { RequestsService, type QueueRequest } from './requests.service.ts';
export { FROM_FILE, SettingsService, type SettingsOptions } from './settings.service.ts';
export { SettingsRepository, type StoredSettings } from './settings.repository.ts';
export {
  CompanionViewRepository,
  type AgentRow,
  type CompanionRow,
  type CompanionViewStore,
} from './view.repository.ts';
export {
  CompanionViewService,
  type CompanionInput,
  type CompanionView,
  type CompanionViewApi,
} from './view.service.ts';
export * as channelHooks from './utils/channel-hooks.ts';
export {
  CompanionDb,
  EMPTY,
  EVENTS_SHOWN,
  LINES_SHOWN,
  POLLS_SHOWN,
  TASK_KINDS,
  TASK_OUTCOMES,
  TASKS_SHOWN,
  type Board,
  type Case,
  type CasePage,
  type CaseShow,
  type EventRow,
  type Json,
  type Task,
  type TaskCounts,
  type TaskKind,
  type TaskOutcome,
  type TaskPage,
} from './utils/companion-db.ts';
export {
  CODE,
  defaults,
  options,
  run,
  SLACK_MANIFEST,
  SLACK_NEW_APP,
  STATE,
  USAGE,
  type Deps,
  type Options,
  type Records,
} from './utils/command.ts';
export { LIVE, names } from './utils/live.ts';
export { tail } from './utils/log.ts';
export * as records from './utils/records.ts';
export {
  answerAgent,
  channelRefusal,
  companionsOf,
  intake,
  OLD_REQUEST,
  requestOf,
  shownOf,
  take,
  takeOld,
  writeResult,
  type Answer,
  type Shown,
} from './utils/requests.ts';
export {
  askedIn,
  companionCases,
  companionLogs,
  companionPage,
  companionSecrets,
  companionTask,
  companionTasks,
  faces,
  health,
  LEDGER_SHOWN,
  outcome,
  OUTCOMES,
  reviewSummary,
  type Outcome,
} from './utils/screens.ts';
export {
  checked,
  DMS,
  LIVE_WITHIN,
  LOG_TAIL,
  stateOf,
  withoutWorkspaceModes,
  WORKSPACE_CHOICES,
  type AppLink,
  type Companion,
  type Feature,
  type Setting,
  type State,
  type TemplateUpdate,
} from './utils/view.ts';
export { agents as docketAgents, companions as docketCompanions } from './view.schema.ts';
