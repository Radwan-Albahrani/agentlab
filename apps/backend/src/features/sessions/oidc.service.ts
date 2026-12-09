// Private HTTPS sign-in: the gate as an OIDC client (code flow + PKCE) of an Access for SaaS application. Its cookies
// are Fernet tokens under keys derived from session.key, exactly as the Python gate minted them.
import { createHash, randomBytes, type KeyObject } from 'node:crypto';
import { cookieFernet, keyBytes, proof, sameKey } from '@agentlab/platform/auth';
import type { Logger } from '@agentlab/platform/log';
import { urlQuote } from '@agentlab/platform/utils/quote';
import { Context, Effect, Layer } from 'effect';
import { z } from 'zod';
import { attempt } from '../../utils/attempt.ts';
import { getJson, HttpStatus, postForm, type Fetch, type Post } from '../../utils/http.ts';
import { SignInError, TokenError } from './errors.ts';
import { Secrets, SecretsService } from './secrets.service.ts';
import { claims, emailClaim, rs256Kid, rsaKeys } from './utils/jwt.ts';

export const CALLBACK = '/_agentlab/oidc/callback';
export const LOGOUT = '/_agentlab/oidc/logout';
export const SESSION = '__Host-agentlab_session'; // __Host-: Secure, Path=/, this host only
export const PENDING = '__Host-agentlab_oidc';
export const SESSION_TTL = 12 * 3600;
export const PENDING_TTL = 600;
const SESSION_LABEL = 'agentlab session v1';
const PENDING_LABEL = 'agentlab pending v1';

const Discovery = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  jwks_uri: z.string(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});
export type Discovery = z.infer<typeof Discovery>;

const TokenAnswer = z.object({ id_token: z.string().min(1) });
const Jwks = z.object({ keys: z.array(z.unknown()) });

function monotonic(): number {
  return performance.now() / 1000;
}

// The discovery document and keys, cached; endpoints must stay on the team's Access domain whatever it says.
export class Provider {
  static readonly maxAge = 3600;
  gap: number;
  private readonly fetch: Fetch;
  private readonly post: Post;
  private readonly log: Logger;
  private conf: Discovery | undefined;
  private confAt = Number.NEGATIVE_INFINITY;
  private confFor: string | undefined;
  private keys = new Map<string, KeyObject>();
  private keysAt = Number.NEGATIVE_INFINITY;
  private loadingKeys: Promise<void> | undefined;

  constructor(log: Logger, fetch: Fetch = getJson, post: Post = postForm, gap = 30) {
    this.log = log;
    this.fetch = fetch;
    this.post = post;
    this.gap = gap;
  }

  static issuer(team: string, clientId: string): string {
    return `https://${team}.cloudflareaccess.com/cdn-cgi/access/sso/oidc/${clientId}`;
  }

  // Forget the cached discovery document (tests, and a client id that changed is caught by the issuer anyway).
  forget(): void {
    this.confFor = undefined;
  }

  async config(team: string, clientId: string): Promise<Discovery> {
    const issuer = Provider.issuer(team, clientId);
    if (this.conf && this.confFor === issuer && monotonic() - this.confAt < Provider.maxAge) return this.conf;
    let raw: unknown;
    try {
      raw = await this.fetch(`${issuer}/.well-known/openid-configuration`);
    } catch (error) {
      throw new SignInError({ why: `cannot read the sign-in configuration: ${String(error)}` });
    }
    const parsed = Discovery.safeParse(raw);
    if (!parsed.success || parsed.data.issuer !== issuer) {
      throw new SignInError({ why: 'the sign-in configuration names another issuer' });
    }
    const site = `https://${team}.cloudflareaccess.com/`;
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
      if (!parsed.data[k].startsWith(site)) throw new SignInError({ why: `${k} is not on ${site}` });
    }
    this.conf = parsed.data;
    this.confAt = monotonic();
    this.confFor = issuer;
    this.keys = new Map();
    this.keysAt = Number.NEGATIVE_INFINITY;
    return parsed.data;
  }

  async key(conf: Discovery, kid: string | undefined): Promise<KeyObject> {
    // a fetch under way: wait for its keys rather than judge by the old ones, as Python's lock did
    if (this.loadingKeys) await this.loadingKeys;
    const age = monotonic() - this.keysAt;
    if (age > Provider.maxAge || ((kid === undefined || !this.keys.has(kid)) && age > this.gap)) {
      this.loadingKeys ??= this.loadKeys(conf).finally(() => {
        this.loadingKeys = undefined;
      });
      await this.loadingKeys;
    }
    const key = kid === undefined ? undefined : this.keys.get(kid);
    if (!key) throw new SignInError({ why: 'unknown signing key' });
    return key;
  }

  private async loadKeys(conf: Discovery): Promise<void> {
    this.keysAt = monotonic();
    try {
      this.keys = rsaKeys(Jwks.parse(await this.fetch(conf.jwks_uri)).keys);
    } catch (error) {
      this.log.warn(`cannot fetch the sign-in keys: ${String(error)}`);
    }
  }

  // The code for an ID token (the client secret by HTTP Basic unless only POST is offered).
  async exchange(
    conf: Discovery,
    clientId: string,
    clientSecret: string,
    code: string,
    verifier: string,
    redirectUri: string,
  ): Promise<string> {
    const form: Record<string, string> = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      client_id: clientId,
    };
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    const methods = conf.token_endpoint_auth_methods_supported?.length
      ? conf.token_endpoint_auth_methods_supported
      : ['client_secret_basic'];
    if (methods.includes('client_secret_basic')) {
      headers['Authorization'] =
        `Basic ${Buffer.from(`${urlQuote(clientId, '')}:${urlQuote(clientSecret, '')}`).toString('base64')}`;
    } else {
      form['client_secret'] = clientSecret;
    }
    let reply: unknown;
    try {
      reply = await this.post(conf.token_endpoint, form, headers);
    } catch (error) {
      if (error instanceof SignInError) throw error;
      if (error instanceof HttpStatus) throw new SignInError({ why: `token endpoint answered HTTP ${error.status}` });
      throw new SignInError({ why: `token endpoint unreachable: ${String(error)}` });
    }
    const answer = TokenAnswer.safeParse(reply);
    if (!answer.success) throw new SignInError({ why: 'no ID token in the answer' });
    return answer.data.id_token;
  }

  // The lowercased email in a valid ID token for this application and sign-in.
  async verify(conf: Discovery, clientId: string, token: string, nonce: string): Promise<string> {
    try {
      const key = await this.key(conf, rs256Kid(token));
      const payload = await claims(token, key, {
        audience: clientId,
        issuer: conf.issuer,
        required: ['exp', 'iat', 'iss', 'aud', 'nonce'],
      });
      if (!sameKey(String(payload['nonce']), nonce)) throw new SignInError({ why: 'wrong nonce' });
      if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload['azp'] !== clientId) {
        throw new SignInError({ why: 'token issued to another client' });
      }
      return emailClaim(payload, 'no email in the ID token');
    } catch (error) {
      if (error instanceof TokenError) throw new SignInError({ why: error.message });
      throw error;
    }
  }
}

const SessionData = z.object({ e: z.string(), h: z.string(), x: z.number().int() });
export const PendingData = z.object({ s: z.string(), n: z.string(), v: z.string(), r: z.string(), h: z.string() });
export type PendingData = z.infer<typeof PendingData>;

export interface Started {
  location: string; // the provider's authorization URL
  cookie: string; // Set-Cookie for the pending sign-in
}

function token(): string {
  return randomBytes(32).toString('base64url'); // Python's secrets.token_urlsafe(32)
}

function nowSeconds(): number {
  return Date.now() / 1000;
}

export function cleared(name: string): string {
  return `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

export class SignIn {
  readonly secrets: Secrets;
  readonly provider: Provider;
  private readonly now: () => number;

  constructor(folder: string, provider: Provider, now: () => number = nowSeconds) {
    this.secrets = new Secrets(folder);
    this.provider = provider;
    this.now = now;
  }

  ready(): boolean {
    return this.secrets.ready();
  }

  live(): boolean {
    return this.ready() && this.secrets.live();
  }

  // X-Agentlab-Proof for this answer; '' without a session key.
  proof(user: string, admin: string, agent: string): string {
    const key = this.secrets.get('key');
    return key ? proof(keyBytes(key), user, admin, agent, this.now()) : '';
  }

  private seal(label: string, data: object): string {
    return cookieFernet(this.secrets.get('key'), label).encrypt(Buffer.from(JSON.stringify(data)), this.now());
  }

  private open(label: string, value: string, ttl: number): unknown {
    const key = this.secrets.get('key');
    if (!value || !key) return undefined;
    const plain = cookieFernet(key, label).decrypt(value, ttl, this.now());
    if (!plain) return undefined;
    try {
      return JSON.parse(plain.toString('utf8')) as unknown;
    } catch {
      return undefined;
    }
  }

  sessionCookie(email: string, host: string): string {
    const value = this.seal(SESSION_LABEL, { e: email, h: host, x: Math.trunc(this.now()) + SESSION_TTL });
    return `${SESSION}=${value}; Path=/; Max-Age=${SESSION_TTL}; HttpOnly; Secure; SameSite=Lax`;
  }

  // The person a session cookie names, if it is ours, for this host and not expired; else ''.
  sessionEmail(value: string, host: string): string {
    const data = SessionData.safeParse(this.open(SESSION_LABEL, value, SESSION_TTL));
    if (!data.success || data.data.h !== host || data.data.x < this.now()) return '';
    return data.data.e.includes('@') ? data.data.e : '';
  }

  // The sign-in under way on this host (its pending cookie), if any.
  pending(value: string, host: string): PendingData | undefined {
    const data = PendingData.safeParse(this.open(PENDING_LABEL, value, PENDING_TTL));
    return data.success && data.data.h === host ? data.data : undefined;
  }

  async start(team: string, host: string, next: string): Promise<Started> {
    const clientId = this.secrets.get('clientId');
    const conf = await this.provider.config(team, clientId);
    const pending: PendingData = { s: token(), n: token(), v: token(), r: next, h: host };
    const challenge = createHash('sha256').update(pending.v).digest('base64url');
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: `https://${host}${CALLBACK}`,
      scope: 'openid email profile',
      state: pending.s,
      nonce: pending.n,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const sealed = this.seal(PENDING_LABEL, pending);
    return {
      location: `${conf.authorization_endpoint}?${query.toString()}`,
      cookie: `${PENDING}=${sealed}; Path=/; Max-Age=${PENDING_TTL}; HttpOnly; Secure; SameSite=Lax`,
    };
  }

  // The person who signed in, from the callback's query and the pending sign-in it must belong to.
  async finish(team: string, host: string, query: URLSearchParams, pending: PendingData | undefined): Promise<string> {
    if (!pending || pending.h !== host) throw new SignInError({ why: 'no sign-in in progress (or it took too long)' });
    if (!sameKey(query.get('state') ?? '', pending.s)) throw new SignInError({ why: 'wrong state' });
    const error = query.get('error');
    if (error) throw new SignInError({ why: `Access said: ${error}` });
    const code = query.get('code') ?? '';
    if (!code) throw new SignInError({ why: 'no code' });
    const clientId = this.secrets.get('clientId');
    const conf = await this.provider.config(team, clientId);
    const redirect = `https://${host}${CALLBACK}`;
    const idToken = await this.provider.exchange(
      conf,
      clientId,
      this.secrets.get('clientSecret'),
      code,
      pending.v,
      redirect,
    );
    return this.provider.verify(conf, clientId, idToken, pending.n);
  }
}

// The sign-in as the sessions' service sees it; without GATE_SECRETS (no `signin`) there are no proofs and no HTTPS
// sign-in.
export class OidcService extends Context.Service<
  OidcService,
  {
    readonly ready: () => boolean;
    readonly live: () => boolean;
    readonly hasKey: () => boolean;
    readonly proof: (user: string, admin: string, agent: string) => string;
    readonly sessionCookie: (email: string, host: string) => string;
    readonly sessionEmail: (value: string, host: string) => string;
    readonly pending: (value: string, host: string) => PendingData | undefined;
    readonly start: (team: string, host: string, next: string) => Effect.Effect<Started, SignInError>;
    readonly finish: (
      team: string,
      host: string,
      query: URLSearchParams,
      pending: PendingData | undefined,
    ) => Effect.Effect<string, SignInError>;
  }
>()('agentlab/gate/sessions/OidcService') {
  static layer(signin: SignIn | undefined): Layer.Layer<OidcService, never, SecretsService> {
    const absent = Effect.fail(new SignInError({ why: 'HTTPS sign-in has no secrets folder' }));
    return Layer.effect(
      OidcService,
      Effect.gen(function* make() {
        const secrets = yield* SecretsService;
        return OidcService.of({
          ready: () => secrets.ready(),
          live: () => secrets.ready() && secrets.live(),
          hasKey: () => Boolean(secrets.get('key')),
          proof: (user, admin, agent) => signin?.proof(user, admin, agent) ?? '',
          sessionCookie: (email, host) => signin?.sessionCookie(email, host) ?? '',
          sessionEmail: (value, host) => signin?.sessionEmail(value, host) ?? '',
          pending: (value, host) => signin?.pending(value, host),
          start: (team, host, next) => (signin ? attempt(SignInError, () => signin.start(team, host, next)) : absent),
          finish: (team, host, query, pending) =>
            signin ? attempt(SignInError, () => signin.finish(team, host, query, pending)) : absent,
        });
      }),
    );
  }
}
