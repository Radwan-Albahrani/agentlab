# Channels

A person's chat-app connections as a service of their own: each **channel** is one connection to one app account (a
Slack app install, a Telegram or Discord bot, a WhatsApp device through GOWA), run by an actor with its lifecycle
machine, and serves the companions **attached** to it. Not rendered or started by agentctl yet, and no companion uses
it yet.

- **Adapters**: each app's transport comes from `@agentlab/chat-adapters` (loaded by id from the registry in
  `@agentlab/cluster`), built from a context this service makes: the channel's secrets folder, its rows in
  `channels.db`, and default handling made from its attachments.
- **Lifecycle** (`src/machine.ts`): `unconfigured → connecting → live`, `pairing`, `offline` (retry n of 8, backoff to
  5 min), `failed` (typed reason), `paused`, `removing → removed`. An illegal move throws; the snapshot is persisted.
- **Inbound**: what a channel hears is routed to one attached companion (the thread's owner, then a trigger word or
  name, then the channel's default for a DM or bare mention, else nobody) and queued on `channel-in.<companion>` with
  job id `<channel>.<conversation>.<event ts>`, so a re-delivery never queues twice.
- **Outbound**: a companion's sends on `channel-out.<channel>` (job id `<companion>.<key>`, one at a time); its
  `beforeSend` and `render` hooks run, then the safety floor (`src/floor.ts`), which nothing can loosen.
- **Hooks** (`src/hooks.ts`): a companion may take over `canGiveWork`, `isTriggered`, `route`, `onInbound`, `render`
  and `beforeSend` by serving `@agentlab/contracts/channels` `hooks` at its attachment's URL; a slow, failing or
  wrong-version hook counts as not there and the default decides.
- **API** (`src/api.ts`, :8794): `GET /api/channels`, `POST /api/channels/query` (a companion's key, through channels it
  is attached to), `POST /api/channels/apply` and `/control` (the control key). Attachments that collide on one channel
  (a trigger word for two companions, two defaults) are refused whole.

Env: `CHANNELS_DATA` (/data: channels.db, files/, spool/), `CHANNELS_SECRETS` (/secrets/<channel id>/),
`CHANNELS_KEYS` (/keys: control.key, companions/<name>.key), `AGENTLAB_QUEUE` (the person's Valkey socket).
