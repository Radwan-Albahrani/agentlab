// Everything a request of the hub reads and writes, made once at start (tests make their own over example data).
import { ClusterFile, SECRETS, withHostAgent, type ClusterJson } from '@agentlab/platform/cluster';
import { HUB_KEY_FILE } from '@agentlab/core/hub-companion';
import { logger, type Logger } from '@agentlab/platform/log';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountsKey, accountsUrl, AgentsClient, type AgentsApi } from '@/features/agents/index.ts';
import { ChannelsClient, ChannelsSettingsClient } from '@/features/channels/index.ts';
import {
  CompanionsAsksClient,
  CompanionsHubService,
  CompanionsReaderRepository,
  type HubCompanionsApi,
} from '@/features/companions/index.ts';
import { RoutingRulesRepository, RoutingRulesService, type RoutingRulesApi } from '@/features/routing-rules/index.ts';
import type { Env } from './env.ts';
import type { DisplayApi } from '@/features/display/index.ts';
import { cancelledRuns, ChatsActivityHost, ChatsActivityService, type T3ActivityApi } from '@/features/chats/index.ts';
import type { InboxApi } from '@/features/inbox/index.ts';
import type { Background } from '@/features/jobs/index.ts';
import {
  PushBarkClient,
  PushWebpushClient,
  type BarkApi,
  type PushApi,
  type PushSentService,
  type PushService,
  type SentApi,
  type WatcherApi,
  type WebPushApi,
} from '@/features/push/index.ts';
import { peopleOf } from '@/features/people/index.ts';
import type { MapEntry, SecretStore } from '@/features/secrets/index.ts';
import { importHubFiles } from '@/core/migrate/hub-files.ts';
import { barkApiOf, featuresOf, webPushApiOf } from '@/entry/hub/layers.ts';
import {
  ComputersController,
  ComputersLayer,
  ComputersService,
  type ComputersApi,
} from '@/features/computers/index.ts';
import { StacksRenderedService, StacksService, stacksApiOf, type StacksApi } from '@/features/stacks/index.ts';
import { OverviewChangesService, type ChangesApi } from '@/features/overview/index.ts';
import { Docket } from '@/entry/hub/docket.ts';
import { Effect, Layer, type Context } from 'effect';
import { Host } from '@/core/host-client.ts';
import { MIGRATIONS, openDatabase } from '@/core/database.ts';

export interface Hub {
  readonly env: Env;
  readonly log: Logger;
  cluster(): ClusterJson;
  readonly host: Host;
  readonly agents: AgentsApi;
  readonly fetch: typeof fetch | undefined; // tests: the fakes (an agent's T3 here; the rest have their own clients)
  readonly docket: Docket;
  readonly publishedDocket: Docket | null; // Docket's listener for the published port's person (one-person clusters)
  readonly changes: ChangesApi; // what changed upstream, for every open tab
  readonly secrets: SecretStore;
  readonly companions: HubCompanionsApi;
  readonly rules: RoutingRulesApi; // what the owner set for each companion's notices, routing and instructions: config.db
  readonly computers: ComputersApi; // the computers agents use through agentlab-local, and the relay's view of them
  readonly computersController: Context.Service.Shape<typeof ComputersController>; // the relay's routes
  readonly stacks: StacksApi; // the compose files agentctl rendered
  readonly display: DisplayApi;
  readonly inbox: InboxApi;
  readonly push: PushApi; // push subscriptions, Bark settings, snoozes' log: hub.db
  readonly sent: SentApi; // what was already sent, so a restart sends nothing twice: hub.db
  readonly bark: BarkApi;
  readonly webpush: WebPushApi;
  readonly pushLayer: Layer.Layer<PushService | PushSentService>; // what the pusher and the watcher read
  readonly t3: T3ActivityApi;
  readonly background: Background;
  readonly companionApi: Context.Service.Shape<typeof CompanionsAsksClient>;
  readonly channels: Context.Service.Shape<typeof ChannelsClient>;
  readonly settings: Context.Service.Shape<typeof ChannelsSettingsClient>; // what the owner set for each companion on its channels (the channels service's)
  close(): void; // hub.db
  build: string; // the web app's build, sent on every reply
  watcher: WatcherApi | null; // the phone-ping loop, when Bark is set up
}

export interface Parts {
  secretsMap?: Record<string, MapEntry>; // tests; otherwise @agentlab/platform/cluster's one map
  background: Background;
  fetch?: typeof fetch; // tests: the fake agents, companions, host and Docket
  log?: Logger;
}

export function makeHub(env: Env, parts: Parts): Hub {
  const log = parts.log ?? logger('hub');
  const file = new ClusterFile(env.config, (why) => {
    log.error(why);
  });
  const read = new WeakMap<ClusterJson, ClusterJson>(); // each version read -> it with the host agent
  const cluster = (): ClusterJson => {
    const c = file.get();
    let out = read.get(c);
    if (!out) {
      out = withHostAgent(c, rawCluster(env.config));
      read.set(c, out);
    }
    return out;
  };
  const store = openDatabase(join(env.data, 'hub.db'), MIGRATIONS.hub);
  Effect.runSync(
    importHubFiles({
      db: store.db,
      data: env.data,
      people: () => peopleOf(cluster()),
      log,
    }),
  );
  const features = featuresOf(
    { db: store.db, now: Date.now, cluster, log },
    {
      root: env.secrets,
      map: parts.secretsMap ?? SECRETS,
      extra: { folder: env.extraSecrets, map: env.extraSecretsMap, label: env.extraSecretsLabel },
    },
  );
  const agents = AgentsClient.make(
    (id) => accountsUrl(cluster(), env.agentUrl, id),
    (id) => accountsKey(env.secrets, id),
    parts.fetch,
  );
  const channels = ChannelsClient.make(env.secrets, parts.fetch);
  const rules = Effect.runSync(
    Effect.service(RoutingRulesService).pipe(
      Effect.provide(RoutingRulesService.layer.pipe(Layer.provide(RoutingRulesRepository.layer))),
    ),
  );
  const settings = ChannelsSettingsClient.make(channels, cluster, rules, (name) => join(env.companions, name), log);
  const companions = Effect.runSync(
    Effect.service(CompanionsHubService).pipe(
      Effect.provide(
        CompanionsHubService.layer({
          root: env.companions,
          cluster,
          agentsDir: env.agents,
          secrets: features.secrets,
          channelSettings: settings,
          rendered: env.rendered,
        }).pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(RoutingRulesService, rules), CompanionsReaderRepository.layer)),
        ),
      ),
    ),
  );
  const computers = Effect.runSync(
    Effect.all({ service: ComputersService, controller: ComputersController }).pipe(
      Effect.provide(ComputersLayer(env.data, parts.fetch ? { fetch: parts.fetch } : {})),
    ),
  );
  return {
    env,
    log,
    cluster,
    host: new Host({ base: 'http://host', unix: env.hostSocket, ...(parts.fetch ? { fetch: parts.fetch } : {}) }),
    agents,
    fetch: parts.fetch,
    docket: new Docket(env.docketUrl, parts.fetch),
    publishedDocket: env.docketPublishedUrl ? new Docket(env.docketPublishedUrl, parts.fetch) : null,
    changes: Effect.runSync(Effect.service(OverviewChangesService).pipe(Effect.provide(OverviewChangesService.layer))),
    companions,
    rules,
    computers: computers.service,
    computersController: computers.controller,
    stacks: stacksApiOf(
      Effect.runSync(
        Effect.service(StacksService).pipe(
          Effect.provide(StacksService.layer.pipe(Layer.provide(StacksRenderedService.layer(env.rendered)))),
        ),
      ),
    ),
    ...features,
    bark: barkApiOf(PushBarkClient.make(env.barkUrl, parts.fetch)),
    webpush: webPushApiOf(PushWebpushClient.make(env.data)),
    t3: Effect.runSync(
      Effect.service(ChatsActivityService).pipe(
        Effect.provide(
          ChatsActivityService.layer.pipe(
            Layer.provide(
              Layer.succeed(ChatsActivityHost, {
                activityOf: (id) => agents.t3Activity(id),
                cancelledOf: async (id) => cancelledRuns((await agents.get(id, 'nudges', {})).nudges),
                watchOf: (id, ask) => agents.t3Watch(id, ask),
              }),
            ),
          ),
        ),
      ),
    ),
    background: parts.background,
    companionApi: CompanionsAsksClient.make(
      (name) => env.companionUrl.replaceAll('{name}', name),
      (name) => companionKey(env.secrets, name),
      parts.fetch,
    ),
    channels,
    settings,
    close: store.close,
    build: buildId(env.static),
    watcher: null,
  };
}

function rawCluster(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

// The key a companion takes the hub's calls with (agentctl writes it into its secrets folder), read at each call; ''
// before it exists.
export function companionKey(secrets: string, name: string): string {
  try {
    return readFileSync(join(secrets, 'companions', name, HUB_KEY_FILE), 'utf8').trim();
  } catch {
    return '';
  }
}

// The web app's build, from the meta tag its build writes into index.html: an open page that sees another one on
// /api/events or X-Hub-Build knows a newer app is out. '' when no app is built (tests, a backend run on its own).
export function buildId(staticDir: string): string {
  let html: string;
  try {
    html = readFileSync(join(staticDir, 'index.html'), 'utf8');
  } catch {
    return '';
  }
  const m = /<meta name="hub-build" content="([^"]+)"/.exec(html);
  return m?.[1] ?? createHash('sha256').update(html).digest('hex').slice(0, 12);
}
