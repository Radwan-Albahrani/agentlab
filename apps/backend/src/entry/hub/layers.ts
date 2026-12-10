// The features' services over hub.db and the files, built once from what main opened. The rest of the hub reaches them
// through the plain calls this gives (an Effect where a refusal is the answer).
import { Cause, Effect, Exit, Layer } from 'effect';
import { Refusal } from '@/core/answer.ts';
import { HubBase, type Base } from '@/core/base.ts';
import { Database } from '@/core/database.ts';
import { DisplayService, type DisplayApi } from '@/features/display/index.ts';
import { InboxService, type InboxApi } from '@/features/inbox/index.ts';
import {
  PushService,
  PushSentService,
  type BarkApi,
  type BarkClient,
  type PushApi,
  type SentApi,
  type WebPushApi,
  type WebPushClient,
} from '@/features/push/index.ts';
import { SecretsService, type SecretRefused, type SecretStore, type SecretsOptions } from '@/features/secrets/index.ts';

export interface Features {
  display: DisplayApi;
  inbox: InboxApi;
  push: PushApi;
  sent: SentApi;
  secrets: SecretStore;
  pushLayer: Layer.Layer<PushService | PushSentService>; // what the pusher and the watcher read
}

const run = Effect.runSync;

// A refusal throws as the Refusal the hub answers 400 with; anything else as it came.
function plain<A>(work: Effect.Effect<A, SecretRefused>): A {
  const exit = Effect.runSyncExit(work);
  if (Exit.isSuccess(exit)) return exit.value;
  const error = Cause.squash(exit.cause);
  throw error instanceof Error && '_tag' in error ? new Refusal(error.message, { cause: error }) : error;
}

export const secretStoreOf = (s: SecretsService['Service']): SecretStore => ({
  root: s.root,
  extra: s.extra,
  path: (name) => plain(s.path(name)),
  companionGroups: s.companionGroups,
  appFile: s.appFile,
  missingRequired: (name, app) => plain(s.missingRequired(name, app)),
  secretsMap: () => plain(s.secretsMap),
  all: () => plain(s.all),
  value: (name) => plain(s.value(name)),
  versions: (name) => plain(s.versions(name)),
  save: (name, text, create) => plain(s.save(name, text, create)),
  delete: (name) => {
    plain(s.delete(name));
  },
  restore: (name, version) => plain(s.restore(name, version)),
});

const pushApiOf = (s: PushService['Service']): PushApi => ({
  people: () => run(s.people),
  subscriptions: (email) => run(s.subscriptions(email)),
  subscribe: s.subscribe,
  unsubscribe: (email, endpoint) => run(s.unsubscribe(email, endpoint)),
  settings: (email) => run(s.settings(email)),
  reregister: (email) => run(s.reregister(email)),
  update: (email, change) => run(s.update(email, change)),
  history: (email) => run(s.history(email)),
  record: (p, result) => {
    run(s.record(p, result));
  },
  note: (email, result) => {
    run(s.note(email, result));
  },
});

const sentApiOf = (s: PushSentService['Service']): SentApi => ({
  webPushSeen: (email) => run(s.webPushSeen(email)),
  setWebPushSeen: (email, cases) => {
    run(s.setWebPushSeen(email, cases));
  },
  pingMark: (agent, nowS) => run(s.pingMark(agent, nowS)),
  setPingMark: (agent, mark) => {
    run(s.setPingMark(agent, mark));
  },
  pingedAt: (thread) => run(s.pingedAt(thread)),
  setPingedAt: (thread, seconds) => {
    run(s.setPingedAt(thread, seconds));
  },
  alertsSent: () => run(s.alertsSent),
  addAlerts: (sent) => {
    run(s.addAlerts(sent));
  },
});

// The Bark client as the promises the senders await.
export const barkApiOf = (c: BarkClient): BarkApi => ({
  url: c.url,
  unsendable: c.unsendable,
  payload: c.payload,
  post: (payload) => Effect.runPromise(c.post(payload)),
  check: (key) => Effect.runPromise(c.check(key)),
  serverUp: () => Effect.runPromise(c.serverUp),
});

export const webPushApiOf = (c: WebPushClient): WebPushApi => ({
  publicKey: () => run(c.publicKey),
  vapid: (endpoint, at) => run(c.vapid(endpoint, at)),
  send: (sub, message, caseKey, fetcher) => Effect.runPromise(c.send(sub, message, caseKey, fetcher)),
});

// The one place the layers are provided.
export function featuresOf(base: Base, secrets: SecretsOptions): Features {
  const services = Effect.gen(function* services() {
    return {
      display: yield* DisplayService,
      inbox: yield* InboxService,
      push: yield* PushService,
      sent: yield* PushSentService,
      secrets: yield* SecretsService,
    };
  });
  const needs = Layer.mergeAll(HubBase.layer(base), Database.layer(base.db));
  const pushLayer = Layer.mergeAll(PushService.layer, PushSentService.layer).pipe(Layer.provide(needs));
  const layer = Layer.mergeAll(
    DisplayService.layer,
    InboxService.layer,
    PushService.layer,
    PushSentService.layer,
    SecretsService.layer(secrets),
  ).pipe(Layer.provide(needs));
  const s = Effect.runSync(services.pipe(Effect.provide(layer)));
  return {
    display: {
      load: () => run(s.display.load),
      setMode: s.display.setMode,
      setPresenting: (on) => {
        run(s.display.setPresenting(on));
      },
    },
    inbox: { snoozed: (email) => run(s.inbox.snoozed(email)), snooze: s.inbox.snooze },
    push: pushApiOf(s.push),
    sent: sentApiOf(s.sent),
    secrets: secretStoreOf(s.secrets),
    pushLayer,
  };
}
