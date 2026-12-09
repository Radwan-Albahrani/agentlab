// The channels feature: a person's chat-app connections (channels.db), each run by an actor with its lifecycle, who is
// attached to it and what the owner set for them, what is heard and routed, what is sent, and the API and the webhook; and
// the typed clients of that API: the hub's, the host's reads, the Accounts MCP server and the `channel` command, and the
// companion's chat, which reaches its channels through the same contract.
export * from './schema.ts';
export { ChannelsRepository } from './repository.ts';
export { ConversationsRepository } from './conversations.repository.ts';
export { PoliciesRepository } from './policies.repository.ts';
export { StoreRepository } from './store.repository.ts';
export { ConversationsService } from './conversations.service.ts';
export { SettingsService } from './settings.service.ts';
export { ChannelsRuntime, type Opener, type Runtime, type Sink } from './runtime.service.ts';
export { ChannelsService } from './service.ts';
export { ChannelsController } from './controller.ts';
export { ConfigFile, ConfigService, CHECK_EVERY_MS, ChannelsFile } from './config.service.ts';
export {
  ChannelActor,
  ChannelActors,
  openAdapter,
  type ActorDeps,
  CONNECT_MS,
  DIRECTORY_EVERY,
  WATCH_MS,
} from './actor.service.ts';
export { NotLive, Refused } from './errors.ts';
export { inboundJob, outboundJob, QueueSink, sendWorker } from './jobs.ts';
export { backoffMs, channelMachine, Lifecycle, MAX_BACKOFF_MS, RETRY_CAP, type ChannelEvent } from './machine.ts';
export { ChannelsApi, NO_SERVICE } from './client.ts';
export { ChannelSettings, type Settings } from './settings.client.ts';
export { ChannelsMcp, ChannelTools, fileAsk } from './mcp.ts';
export { ChannelCommand } from './cli.ts';
export { run as runChannelCommand } from './utils/command.ts';
export { keyApprover, NO_APPROVAL_KEY, fatalReason } from './utils/actor.ts';
export { clearStaging, STAGING_KEPT_MS } from './utils/spool.ts';
export { HttpHooks, type Hooks } from './utils/hooks.ts';
export { orphansOf } from './utils/orphans.ts';
export { linkPhone, whatsappPerson } from './utils/phone.ts';
export { channelAct, channelAdd, channelsPage, listensOn } from './utils/screens.ts';
export { dockerReach, type Reach } from './utils/reads.ts';
export * as reads from './utils/reads.ts';
// the companion's side: its chat apps, the channels it is attached to and how it reaches the service
export { type Companion } from './utils/companion.ts';
export * as chat from './utils/chat.ts';
export * as remotes from './utils/remotes.ts';
export { ChannelAway, Connecting, CHANNEL_CONNECT_S } from './utils/away.ts';
export { slack, slackOrNull, useSlack } from './utils/slack-ref.ts';
