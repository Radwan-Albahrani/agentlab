// How the hub reaches a person: their browsers' web push subscriptions, their iPhone's Bark settings and the log of what
// went to it. Times that reach the page are seconds, as the page counts them; hub.db keeps ms.
import { ALERT_KINDS } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '../../hub/utils/base.ts';
import type { Ping, Sent } from './bark.client.ts';
import { tokenless, type Result } from './utils/bark.ts';
import { NotASubscription } from './errors.ts';
import { PushRepository, type BarkRow } from './repository.ts';
import { ALERTS_ON, DEFAULTS, randomText, type BarkSettings, type Reregister } from './utils/settings.ts';
import type { Subscription } from './webpush.client.ts';

export const MAX_SUBSCRIPTIONS = 10; // a person's devices
const HISTORY = 30; // pushes kept in a person's log

export interface PushApi {
  people(): string[]; // everyone with a web push subscription
  subscriptions(email: string): Subscription[];
  // adds this browser's subscription to the person's own (the newest MAX_SUBSCRIPTIONS)
  subscribe(email: string, sub: unknown): Effect.Effect<string, NotASubscription>;
  unsubscribe(email: string, endpoint: string): string;
  settings(email: string): BarkSettings; // made with its encryption key the first time
  reregister(email: string): Reregister | null; // read without making the person's settings
  update(email: string, change: Partial<BarkSettings>): BarkSettings;
  history(email: string): Sent[]; // newest first
  record(p: Ping, result: Result): void;
  // a refusal for want of a push token marks the person's phone for re-registration; a push that went clears it
  note(email: string, result: Result): void;
}

const settingsOf = (row: BarkRow, off: ReadonlySet<string>): BarkSettings => ({
  device_key: row.deviceKey,
  sound: row.sound,
  muted: row.muted,
  min_minutes: row.minMinutes,
  encrypt: row.encrypt,
  enc_key: row.encKey,
  enc_iv: row.encIv,
  alerts: Object.fromEntries(ALERT_KINDS.map((k) => [k, !off.has(k)])) as BarkSettings['alerts'],
  reregister:
    row.deviceKey && row.reregisterAtMs !== null
      ? { at: Math.trunc(row.reregisterAtMs / 1000), reason: row.reregisterReason ?? '' }
      : null,
});

export class PushService extends Context.Service<PushService, PushApi>()('hub/PushService') {
  static readonly layer = Layer.effect(
    PushService,
    Effect.gen(function* push() {
      const { now } = yield* HubBase;
      const repo = yield* PushRepository;
      const load = (email: string): BarkSettings => {
        const kept = repo.bark(email);
        if (kept) {
          const off = new Set(kept.alerts.filter((a) => !a.on).map((a) => a.kind));
          return settingsOf(kept.device, off);
        }
        // made once; typed into Bark to turn on encryption
        const made = { ...DEFAULTS, enc_key: randomText(), enc_iv: randomText() };
        save(email, made);
        return made;
      };
      const save = (email: string, s: BarkSettings): void => {
        const mark = s.device_key ? s.reregister : null;
        repo.saveBark(
          {
            email,
            deviceKey: s.device_key,
            sound: s.sound,
            muted: s.muted,
            minMinutes: s.min_minutes,
            encrypt: s.encrypt,
            encKey: s.enc_key,
            encIv: s.enc_iv,
            reregisterAtMs: mark ? mark.at * 1000 : null,
            reregisterReason: mark ? mark.reason : null,
          },
          ALERT_KINDS.filter((kind) => s.alerts[kind] !== ALERTS_ON[kind]).map((kind) => ({
            email,
            kind,
            on: s.alerts[kind],
          })),
        );
      };
      const update = (email: string, change: Partial<BarkSettings>): BarkSettings => {
        const s = { ...load(email), ...change };
        save(email, s);
        return s;
      };
      const reregister = (email: string): Reregister | null => {
        const kept = repo.bark(email);
        return kept ? settingsOf(kept.device, new Set()).reregister : null;
      };
      return {
        people: () => repo.people(),
        subscriptions: (email) =>
          repo.subscriptions(email.toLowerCase()).map((r) => ({
            endpoint: r.endpoint,
            keys: { p256dh: r.p256dh, auth: r.auth },
            at: r.createdMs,
          })),
        subscribe: (email, sub) =>
          Effect.gen(function* subscribe() {
            const given = (typeof sub === 'object' && sub !== null ? sub : {}) as Record<string, unknown>;
            const endpoint = given['endpoint'];
            const keys = given['keys'] as Record<string, unknown> | undefined;
            const ok =
              typeof endpoint === 'string' &&
              endpoint.startsWith('https://') &&
              typeof keys === 'object' &&
              typeof keys['p256dh'] === 'string' &&
              typeof keys['auth'] === 'string';
            if (!ok) return yield* new NotASubscription({ message: 'Not a push subscription.' });
            repo.addSubscription(
              {
                endpoint,
                email: email.toLowerCase(),
                p256dh: String(keys['p256dh']),
                auth: String(keys['auth']),
                createdMs: now(),
              },
              MAX_SUBSCRIPTIONS,
            );
            return 'Notifications are on for this device.';
          }),
        unsubscribe: (email, endpoint) => {
          repo.removeSubscription(email.toLowerCase(), endpoint);
          return 'Notifications are off for this device.';
        },
        settings: (email) => load(email.toLowerCase()),
        reregister: (email) => reregister(email.toLowerCase()),
        update: (email, change) => update(email.toLowerCase(), change),
        history: (email) =>
          repo.log(email.toLowerCase(), HISTORY).map((r) => ({
            at: Math.trunc(r.atMs / 1000),
            kind: r.kind,
            profile: r.profile,
            title: r.title,
            subtitle: r.subtitle,
            body: r.body,
            ok: r.ok,
            detail: r.detail,
          })),
        record: (p, result) => {
          try {
            repo.addLog(
              {
                email: p.person.toLowerCase(),
                atMs: now(),
                kind: p.kind,
                profile: p.profile,
                title: p.title,
                subtitle: p.subtitle,
                body: p.body.slice(0, 160),
                ok: result[0],
                detail: result[0] ? '' : result[1],
              },
              HISTORY,
            );
          } catch {
            // the log is a convenience: a full disk never stops a push
          }
        },
        note: (email, result) => {
          const who = email.toLowerCase();
          if (tokenless(result)) update(who, { reregister: { at: Math.trunc(now() / 1000), reason: result[1] } });
          else if (result[0] && reregister(who)) update(who, { reregister: null });
        },
      };
    }),
  );
}
