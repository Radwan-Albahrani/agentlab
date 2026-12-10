// The hub: the web app and its API on :8080 (behind the edge), the Docket service's notices on :8081 (its network
// only), a one-person cluster's published port on :8082, the phone-ping, homelab-alert and web-push loops, and the
// workers of its own queue.
import { Failing } from '@agentlab/platform/log';
import { runMain } from '@agentlab/platform/io/main';
import { after } from '@agentlab/platform/io/time';
import { connection, recoverStalled, stopWorkers } from '@agentlab/platform/queue';
import { LOCAL } from '@agentlab/platform/auth';
import { Effect, Layer, PubSub } from 'effect';
import { agentIds, ownerOf } from '@agentlab/platform/cluster';
import { as } from '@/features/display/index.ts';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { NotConfigured } from '@/core/errors.ts';
import { readEnv } from './hub/env.ts';
import { makeHub } from './hub/hub.ts';
import { migrate } from '@/core/migrate/hub.ts';
import { AlertsService, ALERTS_POLL } from '@/features/alerts/index.ts';
import { Queues, workers } from '@/features/jobs/index.ts';
import { waitingCases } from '@/features/overview/index.ts';
import { PING_POLL, Pusher, PushService, SentService, SWEEP, Watcher } from '@/features/push/index.ts';
import { buildInternal, buildServer } from '@/entry/hub/server.ts';

const program = Effect.gen(function* hubProgram() {
  const log = yield* Log;
  const http = yield* Http;
  const env = readEnv();
  for (const step of yield* migrate(env)) log.info(`migrated: ${step}`);
  if (!env.queue) {
    return yield* new NotConfigured({
      why: 'AGENTLAB_QUEUE is not set: the hub needs its queue (pushes and asks to companions)',
    });
  }
  const queueConnection = connection(env.queue);
  const queues = new Queues(queueConnection);
  const hub = makeHub(env, { background: queues, log });
  const failing = new Failing(log);
  const senders = { push: hub.push, webpush: hub.webpush, bark: hub.bark, askBox: hub.companionApi };

  const running = workers(queueConnection, senders);
  // a job cut short goes back in line, not left to stall
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      await stopWorkers(running);
      hub.close();
    }),
  );
  for (const w of running) {
    w.on('failed', (job, error) => {
      log.warn(`job ${job?.name ?? '?'} ${job?.id ?? ''} failed:`, error.message);
    });
  }
  for (const q of queues.all) {
    const ids = yield* Effect.promise(() => recoverStalled(q));
    if (ids.length) log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
  }

  // A sensing loop that keeps going whatever one round throws (what it finds becomes jobs).
  const loop = (label: string, everyMs: number, round: () => Promise<void>) =>
    Effect.tryPromise({ try: round, catch: (error) => error }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          failing.worked(label);
        }),
      ),
      Effect.catch((error) =>
        Effect.sync(() => {
          failing.failed(label, error);
        }),
      ),
      Effect.andThen(Effect.sleep(everyMs)),
      Effect.forever,
      Effect.forkScoped,
    );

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
    yield* loop('phone pings', PING_POLL * 1000, () => Effect.runPromise(watcher.round(agentIds(hub.cluster()))));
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
    yield* loop('homelab alerts', ALERTS_POLL * 1000, async () => {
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
  yield* loop('web push', SWEEP * 1000, look);

  // a change of Docket's looks again at once (a burst is one look); the sweep covers the sources that tell nothing yet
  let kicked = false;
  const feed = yield* hub.changes.subscribe;
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* pushOnChange() {
        yield* PubSub.take(feed);
        if (kicked) return;
        kicked = true;
        after(200, () => {
          kicked = false;
          void look();
        });
      }),
    ),
  );

  yield* loop('channel settings', 30_000, () => hub.settings.refresh());

  // the agents' cards are slow to make (the hub keeps them): asked once now, the first page is quick
  void hub.agents.summaries(agentIds(hub.cluster()));

  // Docket's changes, followed once for every tab; both of its listeners answer from the same database
  const dockets = hub.publishedDocket ? [hub.docket, hub.publishedDocket] : [hub.docket];
  Effect.runFork(hub.changes.follow('docket', env.docketUrl, dockets));

  yield* http.serve(buildServer(hub), { host: '0.0.0.0', port: env.port });
  yield* http.serve(buildInternal(hub, new URL(env.docketUrl).hostname), { host: '0.0.0.0', port: env.internalPort });
  log.info(`listening on :${env.port}, Docket's notices on :${env.internalPort}`);
  if (env.publishedOwner && env.publishedAddress) {
    // bound to its own network's address alone: no other container can reach it, so none is taken for its person
    yield* http.serve(buildServer(hub, { published: true }), { host: env.publishedAddress, port: env.publishedPort });
    log.info(`the published port's requests on ${env.publishedAddress}:${env.publishedPort}`);
  } else if (env.publishedOwner)
    log.error('HUB_PUBLISHED_OWNER is set without HUB_PUBLISHED_ADDRESS: not listening for it');
  return yield* Effect.never;
});

runMain(Effect.scoped(program).pipe(Effect.provide(Layer.mergeAll(Log.layer('hub'), Http.layer))));
