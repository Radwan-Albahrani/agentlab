// The hub: the web app and its API on :8080 (behind the edge), the Docket service's notices on :8081 (its network
// only), a one-person cluster's published port on :8082, the phone-ping, homelab-alert and web-push loops, and the
// workers of its own queue.
import { Failing, initWideEvents, logger } from '@agentlab/platform/log';
import { connection, recoverStalled, stopWorkers } from '@agentlab/platform/queue';
import { LOCAL } from '@agentlab/platform/auth';
import { Effect } from 'effect';
import { ids, owner } from './cluster.ts';
import { as } from './ctx.ts';
import { loadDisplay } from './display.ts';
import { readEnv } from './env.ts';
import { makeHub } from './hub.ts';
import { migrate } from './migrate.ts';
import { Alerts, POLL as ALERTS_POLL } from './notify/alerts.ts';
import { Pusher, POLL as PUSH_POLL } from './notify/pusher.ts';
import { POLL as PING_POLL, Watcher } from './notify/watcher.ts';
import { Queues, workers } from './queue.ts';
import { waitingCases } from './screens/home.ts';
import { buildInternal, buildServer } from './server.ts';

const log = logger('hub');
initWideEvents('hub');
const env = readEnv();
for (const step of migrate(env)) log.info(`migrated: ${step}`);
if (!env.queue) throw new Error('AGENTLAB_QUEUE is not set: the hub needs its queue (pushes and asks to companions)');
const queueConnection = connection(env.queue);
const queues = new Queues(queueConnection);
const hub = makeHub(env, { background: queues, log });
const failing = new Failing(log);
const senders = { webpush: hub.webpush, bark: hub.bark, phones: hub.phones, askBox: hub.companionApi };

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

if (env.barkUrl) {
  const watcher = new Watcher(
    hub.t3,
    hub.phones,
    (p) => owner(hub.cluster(), p),
    (p) => queues.bark(p),
  );
  hub.watcher = watcher;
  void loop('phone pings', PING_POLL * 1000, () => watcher.round(ids(hub.cluster())));
  const alerts = new Alerts({
    settings: hub.phones,
    notices: async () => (await hub.host.api.alerts({})).notices,
    admins: () => hub.cluster().auth.admins,
    deliver: (p) => queues.bark(p),
  });
  void loop('homelab alerts', ALERTS_POLL * 1000, async () => {
    await alerts.round();
  });
}

const pusher = new Pusher(hub.webpush, queues, (person) => {
  const ctx = as({ cluster: hub.cluster(), viewer: LOCAL, host: '', display: loadDisplay(hub.displayFile) }, person);
  // no sign-in to show Docket: only the published port's one person, on Docket's listener for them, gets its rows
  return Promise.resolve(waitingCases({ hub, ctx, identity: {}, docket: hub.publishedDocket ?? hub.docket }, person));
});
void loop('web push', PUSH_POLL * 1000, () =>
  pusher.round((person, error) => {
    failing.failed(`web push for ${person}`, error);
  }),
);

void loop('channel settings', 30_000, () => hub.settings.refresh());

// the agents' cards are slow to make (the hub keeps them): asked once now, the first page is quick
void hub.agents.summaries(ids(hub.cluster()));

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
