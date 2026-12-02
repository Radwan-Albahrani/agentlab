// The gate's test harness: a cluster.json in a scratch folder, Access tokens signed by test keys, a fake onboarding,
// and requests through Fastify's inject (the same handlers a real request reaches).
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClusterJson } from '@agentlab/cluster';
import { exampleCluster } from '@agentlab/cluster/testing';
import type { Logger } from '@agentlab/log';
import type { FastifyInstance } from 'fastify';
import { buildGate, type Gate } from './app.ts';
import { GateConfig } from './cluster.ts';
import { Onboarding } from './onboarding.ts';
import { AccessKeys } from './tokens.ts';

export const TEAM = 'example';
export const AUD = 'aud-tag-123';
export const ISS = `https://${TEAM}.cloudflareaccess.com`;
export const DOMAIN = 'agents.example.com';
export const HUB = 'agents-hub.example.com';
export const COOLIFY = 'agents-coolify.example.com';

export interface TestKey {
  priv: KeyObject;
  jwk: Record<string, unknown>;
}

export function newKey(kid: string): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { priv: privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

export const KEY1 = newKey('k1');
export const KEY2 = newKey('k2');

function b64(data: string | Uint8Array): string {
  return Buffer.from(data).toString('base64url');
}

// A JWT signed with RS256; a claim set to undefined is left out.
export function jwt(claims: Record<string, unknown>, key: KeyObject, kid: string): string {
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const body = b64(JSON.stringify(Object.fromEntries(Object.entries(claims).filter(([, v]) => v !== undefined))));
  return `${head}.${body}.${b64(sign('sha256', Buffer.from(`${head}.${body}`), key))}`;
}

// An Access token; `email` null leaves the claim out (an Access service token).
export function token(
  email: string | null = 'sara@example.com',
  over: Record<string, unknown> = {},
  key = KEY1.priv,
  kid = 'k1',
): string {
  const now = Math.trunc(Date.now() / 1000);
  const claims = { email: email ?? undefined, aud: [AUD], iss: ISS, iat: now, nbf: now, exp: now + 600, sub: 'x' };
  return jwt({ ...claims, ...over }, key, kid);
}

// A token under another algorithm, signed (HS256) with `secret` or not at all ('none').
export function forged(alg: 'none' | 'HS256', secret = ''): string {
  const now = Math.trunc(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg, typ: 'JWT', kid: 'k1' }));
  const body = b64(JSON.stringify({ email: 'sara@example.com', aud: [AUD], iss: ISS, iat: now, exp: now + 600 }));
  if (alg === 'none') return `${head}.${body}.`;
  const mac = new Bun.CryptoHasher('sha256', secret).update(`${head}.${body}`).digest();
  return `${head}.${body}.${b64(mac)}`;
}

export function emailIn(tok: string): string | undefined {
  const body = JSON.parse(Buffer.from(tok.split('.')[1] ?? '', 'base64url').toString()) as { email?: string };
  return body.email;
}

export interface ClusterOptions {
  owner?: string;
  mode?: ClusterJson['auth']['mode'];
  audience?: string;
  domain?: string;
  hub?: string;
}

export function cluster(o: ClusterOptions = {}): ClusterJson {
  const base = exampleCluster();
  const agent = (id: string, owner: string, n: number): ClusterJson['agents'][number] => ({
    ...(base.agents[0] as ClusterJson['agents'][number]),
    id,
    owner,
    upstream: `http://agent-${id}`,
    hostname: `agent-${id}`,
    path: `/srv/agentlab/agents/${id}`,
    subnet: `10.207.${n}.0/24`,
  });
  return {
    ...base,
    domain: o.domain ?? DOMAIN,
    hub_domain: o.hub ?? HUB,
    coolify_domain: COOLIFY,
    auth: {
      ...base.auth,
      mode: o.mode ?? 'cloudflare-access',
      admins: ['Admin@Example.com', 'boss@example.com'],
      cloudflare: { ...base.auth.cloudflare, team: TEAM, audience: o.audience ?? AUD, https: false },
      hub_port: 8443,
    },
    agents: [
      agent('sara', o.owner ?? 'sara@example.com', 1),
      agent('omar', 'omar@example.com', 2),
      agent('admin', 'admin@example.com', 3),
    ],
    companions: [],
  };
}

export const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

export interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  header(name: string): string;
  cookies(): string[];
}

export class Harness {
  readonly dir = mkdtempSync(join(tmpdir(), 'gate-test-'));
  readonly path = join(this.dir, 'cluster.json');
  readonly fetches: string[] = [];
  readonly asked: string[] = [];
  jwks: Record<string, unknown>[] = [KEY1.jwk];
  done: Record<string, boolean | Error> = { sara: true, omar: true, admin: true };
  readonly gate: Gate;
  readonly app: FastifyInstance;
  private writes = 0;

  constructor(o: ClusterOptions = {}) {
    this.write(cluster(o));
    this.gate = {
      config: new GateConfig(this.path, quiet),
      keys: new AccessKeys(
        quiet,
        (team) => {
          this.fetches.push(team);
          return Promise.resolve([...this.jwks]);
        },
        0,
      ),
      onboarding: new Onboarding(quiet, (upstream) => {
        const agent = upstream.replace(/^http:\/\/agent-/, '');
        this.asked.push(agent);
        const answer = this.done[agent];
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve(answer ?? false);
      }),
      signin: undefined,
      log: quiet,
    };
    this.app = buildGate(this.gate);
  }

  write(data: unknown, raw?: string): void {
    writeFileSync(this.path, raw ?? JSON.stringify(data));
    this.writes += 1;
    const t = Date.now() / 1000 + this.writes * 10; // a new mtime per write, however fast the test runs
    utimesSync(this.path, t, t);
  }

  async close(): Promise<void> {
    await this.app.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  async http(path: string, headers: Record<string, string | undefined>, method = 'GET'): Promise<Reply> {
    const res = await this.app.inject({
      method: method as 'GET',
      url: path,
      headers: Object.fromEntries(Object.entries(headers).filter((e): e is [string, string] => e[1] !== undefined)),
    });
    const raw = res.headers as Record<string, string | string[] | undefined>;
    return {
      status: res.statusCode,
      headers: raw,
      body: res.body,
      header: (name) => {
        const v = raw[name.toLowerCase()];
        return Array.isArray(v) ? v.join(', ') : (v ?? '');
      },
      cookies: () => {
        const v = raw['set-cookie'];
        return Array.isArray(v) ? v : v ? [v] : [];
      },
    };
  }

  // A pass 1 call; the identity is the mode's headers.
  verify(o: VerifyOptions = {}): Promise<Reply> {
    const said = o.said ?? (o.tok ? emailIn(o.tok) : undefined);
    let cookie = o.cookie;
    if (o.view) cookie = [cookie, `agentlab_view=${o.view}`].filter(Boolean).join('; ');
    return this.http(
      '/verify',
      {
        'X-Forwarded-Host': o.host ?? DOMAIN,
        'X-Forwarded-Port': o.port,
        'X-Forwarded-Uri': o.uri ?? '/',
        'X-Agentlab-Site': o.site,
        'Cf-Access-Jwt-Assertion': o.tok,
        'Cf-Access-Authenticated-User-Email': said,
        Cookie: cookie,
        'Tailscale-User-Login': o.login,
        'Remote-Email': o.remote,
        Accept: o.accept,
      },
      o.method,
    );
  }

  // The agent an allowed answer names (and that it was allowed).
  async agentOf(reply: Promise<Reply>): Promise<string> {
    const r = await reply;
    if (r.status !== 200) throw new Error(`expected 200, got ${r.status}: ${r.body}`);
    return r.header('x-agentlab-agent');
  }

  page(path = '/_agentlab/', o: PageOptions = {}): Promise<Reply> {
    return this.http(
      path,
      {
        Host: o.host ?? DOMAIN,
        'X-Agentlab-User': o.user === null ? undefined : (o.user ?? 'sara@example.com'),
        'X-Agentlab-Agent': o.agent ?? 'sara',
        'X-Agentlab-Admin': o.admin ?? '0',
        'X-Agentlab-Site': o.site,
      },
      o.method,
    );
  }
}

export interface VerifyOptions {
  host?: string;
  port?: string;
  uri?: string;
  view?: string;
  site?: string;
  method?: string;
  tok?: string;
  said?: string;
  cookie?: string;
  login?: string;
  remote?: string;
  accept?: string;
}

export interface PageOptions {
  user?: string | null;
  agent?: string;
  admin?: string;
  host?: string;
  site?: string;
  method?: string;
}
