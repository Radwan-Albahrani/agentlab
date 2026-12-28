// The Accounts app's routes for the `review-pr` command, on loopback with the agent's Accounts key.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { client, type Client } from '@agentlab/core';
import { KEY_HEADER, PORT } from '@agentlab/core/accounts';
import { chatReviewOwner } from '@agentlab/core/chat-review';
import { Context, Effect, Layer } from 'effect';

// Sizing reads the diff with a model, and a post makes many GitHub calls.
const TIMEOUT_MS = 600_000;

export type ReviewCalls = Client<typeof chatReviewOwner>;

export class ReviewsOwnerClient extends Context.Service<
  ReviewsOwnerClient,
  {
    // the calls, with the key in `home`'s config (the user's home by default)
    readonly calls: (home?: string) => Effect.Effect<ReviewCalls>;
  }
>()('agentlab/reviews/ReviewsOwnerClient', {
  make: Effect.sync(() => ({
    calls: (home = process.env['HOME'] ?? homedir()) =>
      Effect.sync(() => {
        let key = '';
        try {
          key = readFileSync(join(home, '.config', 'agent', 'accounts-key'), 'utf8').trim();
        } catch {
          // no key: the Accounts app refuses the call
        }
        return client(chatReviewOwner, {
          base: `http://127.0.0.1:${PORT}`,
          timeoutMs: TIMEOUT_MS,
          headers: { [KEY_HEADER]: key },
        });
      }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
