// Cloudflare Access tokens: signed by the team's keys, for this application, with an email.
import type { KeyObject } from 'node:crypto';
import type { Logger } from '@agentlab/platform/log';
import { Context, Effect, Layer } from 'effect';
import { attempt } from '@/core/utils/attempt.ts';
import { fetchKeys, type FetchKeys } from '@/core/http.ts';
import { TokenError } from './errors.ts';
import { claims, emailIn, kidOf, rsaKeys } from './utils/jwt.ts';

const MAX_AGE = 3600;

export interface SessionsTokens {
  // the signing keys: an unknown kid refetches at most once per `gap` s, so junk tokens can't hammer Cloudflare
  gap: number;
  // the lowercased email of an Access token for this team and application, or why it is no good
  readonly emailOf: (token: string, team: string, audience: string) => Effect.Effect<string, TokenError>;
}

export class SessionsTokensService extends Context.Service<SessionsTokensService, SessionsTokens>()(
  'agentlab/sessions/SessionsTokensService',
) {
  static make(log: Logger, fetchTeamKeys: FetchKeys = fetchKeys, gap = 30): SessionsTokens {
    let team: string | undefined;
    let keys = new Map<string, KeyObject>();
    let at = Number.NEGATIVE_INFINITY;
    let loading: Promise<void> | undefined;

    const load = async (wanted: string): Promise<void> => {
      at = performance.now() / 1000;
      if (wanted !== team) {
        team = wanted;
        keys = new Map();
      }
      let found: unknown;
      try {
        found = await fetchTeamKeys(wanted);
      } catch (error) {
        log.warn(`cannot fetch Access keys for ${wanted}: ${String(error)}`);
        return;
      }
      keys = rsaKeys(found, (kid, why) => {
        log.warn(`skipping Access key ${kid}: ${why}`);
      });
    };

    const keyOf = (wanted: string, kid: string | undefined): Effect.Effect<KeyObject, TokenError> =>
      Effect.gen(function* keyOfKid() {
        // a fetch under way (a page's parallel requests right after a start): wait for its keys, as Python's lock did
        if (loading) yield* Effect.promise(() => loading as Promise<void>);
        const age = performance.now() / 1000 - at;
        const unknown = kid === undefined || !keys.has(kid);
        if (wanted !== team || age > MAX_AGE || (unknown && age > self.gap)) {
          loading ??= load(wanted).finally(() => {
            loading = undefined;
          });
          yield* Effect.promise(() => loading as Promise<void>);
        }
        const key = kid === undefined ? undefined : keys.get(kid);
        if (!key) return yield* new TokenError({ why: 'unknown signing key' });
        return key;
      });

    const self: SessionsTokens = {
      gap,
      emailOf: (token, wanted, audience) =>
        Effect.gen(function* emailOf() {
          if (!token) return yield* new TokenError({ why: 'no token' });
          if (!wanted || !audience) {
            return yield* new TokenError({ why: 'auth.cloudflare.team / audience not configured' });
          }
          const key = yield* keyOf(wanted, yield* kidOf(token));
          const payload = yield* attempt(TokenError, () =>
            claims(token, key, {
              audience,
              issuer: `https://${wanted}.cloudflareaccess.com`,
              required: ['exp', 'iat', 'iss', 'aud'],
            }),
          );
          return yield* emailIn(payload);
        }),
    };
    return self;
  }

  static layer(tokens: SessionsTokens): Layer.Layer<SessionsTokensService> {
    return Layer.succeed(SessionsTokensService, tokens);
  }
}
