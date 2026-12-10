// The hub: the web app and its API on :8080 (behind the edge), the Docket service's notices on :8081 (its network
// only), a one-person cluster's published port on :8082, the phone-ping, homelab-alert and web-push loops, and the
// workers of its own queue.
import { Failing, initWideEvents, logger } from '@agentlab/platform/log';
import { connection, recoverStalled, stopWorkers } from '@agentlab/platform/queue';
import { LOCAL } from '@agentlab/platform/auth';
import { Effect, Layer, PubSub } from 'effect';
import { agentIds, ownerOf } from '@agentlab/platform/cluster';
import { as } from '@/features/display/index.ts';
import { readEnv } from './hub/env.ts';
import { makeHub } from './hub/hub.ts';
import { migrate } from '@/utils/migrate/hub.ts';
import { AlertsService, ALERTS_POLL } from '@/features/alerts/index.ts';
import { Queues, workers } from '@/features/jobs/index.ts';
import { waitingCases } from '@/features/overview/index.ts';
import { PING_POLL, Pusher, PushService, SentService, SWEEP, Watcher } from '@/features/push/index.ts';
import { buildInternal, buildServer } from '@/entry/hub/server.ts';

const log = logger('hub');
initWideEvents('hub');
const env = readEnv();
for (const step of migrate(env)) log.info(`migrated: ${step}`);
if (!env.queue) throw new Error('AGENTLAB_QUEUE is not set: the hub needs its queue (pushes and asks to companions)');
const queueConnection = connection(env.queue);
const queues = new Queues(queueConnection);
const hub = makeHub(env, { background: queues, log });
const failing = new Failing(log);
const senders = { push: hub.push, webpush: hub.webpush, bark: hub.bark, askBox: hub.companionApi };

const running = workers(queueConnection, senders);
for (const w of running) {
  w.on('failed', (job, error) => {
    log.warn(`job ${job?.name ?? '?'} ${job?.id ?? ''} failed:`, error.message);
  });
}
for (const q of queues.all) {
  const ids = await recoverStalled(q);
  if (ids.length) log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
}
const stop = async (): Promise<void> => {
  await stopWorkers(running); // a job cut short goes back in line, not left to stall
  hub.close();
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());

// A sensing loop that keeps going whatever one round throws (what it finds becomes jobs).
async function loop(label: string, everyMs: number, round: () => Promise<void>): Promise<never> {
  for (;;) {
    try {
      await round();
      failing.worked(label);
    } catch (error) {
      failing.failed(label, error);
    }
    await Bun.sleep(everyMs);
  }
}

// what the push services read: the settings and the record of what was sent, made with the hub
const pushed = Layer.mergeAll(Layer.succeed(PushService, hub.push), Layer.succeed(SentService, hub.sent));

if (env.barkUrl) {
  const watcher = Effect.runSync(
    Effect.service(Watcher).pipe(
      Effect.provide(
        Watcher.layer({
          t3: hub.t3,
          owner: (p) => ownerOf(hub.cluster(), p),
          deliver: (p) => queues.bark(p),
        }).pipe(Layer.provide(pushed)),
      ),
    ),
  );
  hub.watcher = watcher;
  void loop('phone pings', PING_POLL * 1000, () => Effect.runPromise(watcher.round(agentIds(hub.cluster()))));
  const alerts = Effect.runSync(
    Effect.service(AlertsService).pipe(
      Effect.provide(
        AlertsService.layer({
          settings: hub.push,
          sent: hub.sent,
          notices: async () => (await hub.host.api.alerts({})).notices,
          admins: () => hub.cluster().auth.admins,
          deliver: (p) => queues.bark(p),
        }),
      ),
    ),
  );
  void loop('homelab alerts', ALERTS_POLL * 1000, async () => {
    await Effect.runPromise(alerts.round());
  });
}

const pusher = Effect.runSync(
  Effect.service(Pusher).pipe(
    Effect.provide(
      Pusher.layer({
        background: queues,
        cases: (person) => {
          const ctx = as({ cluster: hub.cluster(), viewer: LOCAL, host: '', display: hub.display.load() }, person);
          // no sign-in to show Docket: only the published port's one person, on Docket's listener for them, gets its rows
          return Promise.resolve(
            waitingCases({ hub, ctx, identity: {}, docket: hub.publishedDocket ?? hub.docket }, person),
          );
        },
      }).pipe(Layer.provide(pushed)),
    ),
  ),
);
// one look at a time, so a change and the sweep never send a case twice
let looking: Promise<void> = Promise.resolve();
const look = (): Promise<void> => {
  looking = looking.then(() =>
    Effect.runPromise(
      pusher.round((person, error) => {
        failing.failed(`web push for ${person}`, error);
      }),
    ),
  );
  return looking;
};
void loop('web push', SWEEP * 1000, look);

// a change of Docket's looks again at once (a burst is one look); the sweep covers the sources that tell nothing yet
let kicked = false;
Effect.runFork(
  Effect.scoped(
    Effect.gen(function* pushOnChange() {
      const feed = yield* hub.changes.subscribe;
      for (;;) {
        yield* PubSub.take(feed);
        if (kicked) continue;
        kicked = true;
        setTimeout(() => {
          kicked = false;
          void look();
        }, 200);
      }
    }),
  ),
);

void loop('channel settings', 30_000, () => hub.settings.refresh());

// the agents' cards are slow to make (the hub keeps them): asked once now, the first page is quick
void hub.agents.summaries(agentIds(hub.cluster()));

// Docket's changes, followed once for every tab; both of its listeners answer from the same database
const dockets = hub.publishedDocket ? [hub.docket, hub.publishedDocket] : [hub.docket];
Effect.runFork(hub.changes.follow('docket', env.docketUrl, dockets));

await buildServer(hub).listen({ host: '0.0.0.0', port: env.port });
await buildInternal(hub, new URL(env.docketUrl).hostname).listen({ host: '0.0.0.0', port: env.internalPort });
log.info(`listening on :${env.port}, Docket's notices on :${env.internalPort}`);
if (env.publishedOwner && env.publishedAddress) {
  // bound to its own network's address alone: no other container can reach it, so none is taken for its person
  await buildServer(hub, { published: true }).listen({ host: env.publishedAddress, port: env.publishedPort });
  log.info(`the published port's requests on ${env.publishedAddress}:${env.publishedPort}`);
} else if (env.publishedOwner)
  log.error('HUB_PUBLISHED_OWNER is set without HUB_PUBLISHED_ADDRESS: not listening for it');
