// The chats feature: the agent's T3 chats on every side of the cluster. The agent's Accounts app keeps whose each chat is
// (runs.db's chats), answers what the rest of agentlab asks of its T3 (the owner's `runtime` routes) and serves the
// companions' bridge; the hub keeps what each agent's chats are doing; a companion reaches the bridge through its client
// and routes each new chat to a project. Only the accounts entry imports @agentlab/t3: everything here reaches T3
// through the Ctx's T3 access, so the hub and the companion load this index without it.
export { CHAT_PURPOSES, chats, type Chat, type ChatPurpose } from './schema.ts';
export { ChatsRepository } from './repository.ts';
export { ChatsService, GRANT_WAIT_MS, START_KEPT_MS, type BridgeStart, type MentionStart } from './service.ts';
export {
  cancelledRuns,
  LIVE_FRESH,
  NEWEST_TTL,
  T3Activity,
  type ActivityOf,
  type CancelledOf,
  type FailedChat,
  type Live,
  type PausedChat,
  type RunningChat,
  type SinceFailing,
  type T3ActivityApi,
  type WatchOf,
} from './activity.service.ts';
export { Runtime, type RuntimeApi } from './runtime.service.ts';
export { RuntimeController, type Run } from './runtime.controller.ts';
export { BridgeController } from './bridge.controller.ts';
export { companionOf, owns, type BridgeDeps } from './utils/bridge.ts';
export { useCompanions } from './utils/companions.ts';
export { answerOf } from './utils/answer.ts';
export * as bridgeClient from './utils/bridge-client.ts';
export { realChats, type Chats, type ChatRuns, type Sent, type Tree, type Turn } from './utils/chats.ts';
export { describeApproval, describeQuestion, requestItem } from './utils/pending.ts';
export * as projects from './utils/projects.ts';
export { releaseWorktrees, triage } from './utils/triage.ts';
