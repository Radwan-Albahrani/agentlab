// Cloudflare Access tokens: signed by the team's keys, for this application, with an email.
import type { KeyObject } from 'node:crypto';
import type { Logger } from '@agentlab/platform/log';
import { Context, type Effect, Layer } from 'effect';
import { attempt } from '../../gate/utils/attempt.ts';
import { TokenError } from './errors.ts';
import { fetchKeys, type FetchKeys } from './utils/http.ts';
import { claims, emailClaim, rs256Kid, rsaKeys } from './utils/jwt.ts';

// Cached signing keys; an unknown kid refetches at most once per `gap` s, so junk tokens can't hammer Cloudflare.
export class AccessKeys {
  static readonly maxAge = 3600;
  gap: number;
  private readonly fetchKeys: FetchKeys;
  private readonly log: Logger;
  private team: string | undefined;
  private keys = new Map<string, KeyObject>();
  private at = Number.NEGATIVE_INFINITY;
  private loading: Promise<void> | undefined;

  constructor(log: Logger, fetch: FetchKeys = fetchKeys, gap = 30) {
    this.log = log;
    this.fetchKeys = fetch;
    this.gap = gap;
  }

  async get(team: string, kid: string | undefined): Promise<KeyObject> {
    // a fetch under way (a page's parallel requests right after a start): wait for its keys, as Python's lock did
    if (this.loading) await this.loading;
    const age = performance.now() / 1000 - this.at;
    const unknown = kid === undefined || !this.keys.has(kid);
    if (team !== this.team || age > AccessKeys.maxAge || (unknown && age > this.gap)) {
      this.loading ??= this.load(team).finally(() => {
        this.loading = undefined;
      });
      await this.loading;
    }
    const key = kid === undefined ? undefined : this.keys.get(kid);
    if (!key) throw new TokenError({ why: 'unknown signing key' });
    return key;
  }

  private async load(team: string): Promise<void> {
    this.at = performance.now() / 1000;
    if (team !== this.team) {
      this.team = team;
      this.keys = new Map();
    }
    let found: unknown;
    try {
      found = await this.fetchKeys(team);
    } catch (error) {
      this.log.warn(`cannot fetch Access keys for ${team}: ${String(error)}`);
      return;
    }
    this.keys = rsaKeys(found, (kid, why) => {
      this.log.warn(`skipping Access key ${kid}: ${why}`);
    });
  }
}

export interface TokensOptions {
  keys: AccessKeys;
}

export class TokensService extends Context.Service<
  TokensService,
  {
    // The lowercased email of an Access token for this team and application, or why it is no good.
    readonly emailOf: (token: string, team: string, audience: string) => Effect.Effect<string, TokenError>;
  }
>()('agentlab/gate/sessions/TokensService') {
  static layer(opts: TokensOptions): Layer.Layer<TokensService> {
    const emailOf = async (token: string, team: string, audience: string): Promise<string> => {
      if (!token) throw new TokenError({ why: 'no token' });
      if (!team || !audience) throw new TokenError({ why: 'auth.cloudflare.team / audience not configured' });
      const key = await opts.keys.get(team, rs256Kid(token));
      const payload = await claims(token, key, {
        audience,
        issuer: `https://${team}.cloudflareaccess.com`,
        required: ['exp', 'iat', 'iss', 'aud'],
      });
      return emailClaim(payload);
    };
    return Layer.succeed(TokensService, {
      emailOf: (token, team, audience) => attempt(TokenError, () => emailOf(token, team, audience)),
    });
  }
}
