// Whether a chat is a review's, asked of the Accounts app on loopback with the agent's Accounts key (the owner route the
// hub's chat list uses too).
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { KEY_HEADER, PORT } from '@agentlab/core/accounts';
import { client } from '@agentlab/core';
import { runtime } from '@agentlab/core/runtime';
import { Context, Effect, Layer } from 'effect';
import { ReviewLookupFailed } from './errors.ts';

export class ReviewGuardOwnerClient extends Context.Service<
  ReviewGuardOwnerClient,
  {
    // the Accounts app's answer, with the key in `home`'s config (the user's home by default)
    readonly reviewing: (thread: string, home?: string) => Effect.Effect<boolean, ReviewLookupFailed>;
  }
>()('agentlab/review-guard/ReviewGuardOwnerClient', {
  make: Effect.sync(() => ({
    reviewing: (thread, home = process.env['HOME'] ?? homedir()) =>
      Effect.tryPromise({
        try: async () => {
          let key = '';
          try {
            key = readFileSync(join(home, '.config', 'agent', 'accounts-key'), 'utf8').trim();
          } catch {
            // no key: the Accounts app refuses the call
          }
          const calls = client(runtime, {
            base: `http://127.0.0.1:${PORT}`,
            timeoutMs: 5000,
            headers: { [KEY_HEADER]: key },
          });
          return (await calls.review({ thread })).review;
        },
        catch: (error) => new ReviewLookupFailed({ message: String(error) }),
      }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
