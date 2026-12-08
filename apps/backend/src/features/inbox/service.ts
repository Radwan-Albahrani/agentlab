// Each person's snoozed Needs-you rows: out of their inbox until then, still waiting (the counts keep them). Only
// snoozing: nothing here answers a decision.
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '../../hub/utils/base.ts';
import { WhichRow } from './errors.ts';
import { InboxRepository } from './repository.ts';

export const MAX_DAYS = 7; // the furthest "later" a row can be put off
const DAY_MS = 86_400_000;

export interface InboxApi {
  snoozed(email: string): Record<string, number>; // {row key: until ms} for the rows still put off
  // puts the row off until `untilMs` (at most MAX_DAYS ahead); 0 or a time passed brings it back now
  snooze(email: string, key: string, untilMs: number): Effect.Effect<string, WhichRow>;
}

export class InboxService extends Context.Service<InboxService, InboxApi>()('hub/InboxService') {
  static readonly layer = Layer.effect(
    InboxService,
    Effect.gen(function* inbox() {
      const { now } = yield* HubBase;
      const repo = yield* InboxRepository;
      return {
        snoozed: (email) => repo.snoozed(email.toLowerCase(), now()),
        snooze: (email, key, untilMs) =>
          Effect.gen(function* snooze() {
            if (!key || key.length > 300) return yield* new WhichRow({ message: 'Which row?' });
            const who = email.toLowerCase();
            const at = Math.min(untilMs, now() + MAX_DAYS * DAY_MS);
            if (at > now()) repo.put(who, key, at);
            else repo.remove(who, key);
            repo.clearPassed(now());
            return at > now() ? 'Put off for later.' : 'Back in your inbox.';
          }),
      };
    }),
  );
}
