// GitHub App client: a JWT from the App's id and key, cached installation tokens, REST and GraphQL calls.
import { createSign } from 'node:crypto';
import type { GithubUser } from '@agentlab/platform/companion';

export const API = 'https://api.github.com';
const READ_TRIES = 3; // a GET whose connection drops mid-answer is asked again

export interface Installation {
  id: number;
  account: string;
}

export interface Repo {
  name: string;
  private: boolean;
}

export class GitHubError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(`GitHub ${status}: ${message}`);
    this.name = 'GitHubError';
    this.status = status;
  }
}

export interface CallOptions {
  auth?: string;
  installation?: number;
}

// What the reviewer asks of the App (the tests' fake GitHub has the same).
export interface GitHub {
  slug(): Promise<string>;
  installations(): Promise<Installation[]>;
  token(installation: number): Promise<string>;
  installationFor(repo: string): Promise<number | null>;
  call<T = unknown>(method: string, path: string, body?: unknown, opts?: CallOptions): Promise<T>;
  pages<T = unknown>(path: string, installation: number | null, limit?: number): Promise<T[]>;
  assignees(repo: string, limit?: number): Promise<GithubUser[]>;
  repositories(limit?: number): Promise<Repo[]>;
  graphql<T = unknown>(query: string, installation: number, variables?: Record<string, unknown>): Promise<T>;
}

// The waits between read retries (tests skip them).
export const timing = { sleep: (ms: number): Promise<void> => Bun.sleep(ms) };

function b64url(data: string | Buffer): string {
  return Buffer.from(data).toString('base64url');
}

function epoch(iso: string): number {
  return Date.parse(iso) / 1000;
}

function now(): number {
  return Date.now() / 1000;
}

export class App implements GitHub {
  readonly appId: string;
  private readonly key: string;
  private readonly tokens = new Map<number, [string, number]>(); // installation id -> [token, expires epoch]
  private installs: [number, Installation[]] = [0, []];
  private slugName = '';

  constructor(appId: string | number, privateKey: string) {
    this.appId = String(appId).trim();
    this.key = privateKey;
  }

  private jwt(): string {
    const at = Math.floor(now());
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iat: at - 60, exp: at + 540, iss: this.appId }));
    const signature = createSign('RSA-SHA256').update(`${head}.${claims}`).sign(this.key);
    return `${head}.${claims}.${b64url(signature)}`;
  }

  // The App's slug: its bot is <slug>[bot] in REST and <slug> in GraphQL.
  async slug(): Promise<string> {
    if (!this.slugName) {
      const app = await this.call<{ slug: string }>('GET', '/app', undefined, { auth: `Bearer ${this.jwt()}` });
      this.slugName = app.slug;
    }
    return this.slugName;
  }

  // Where the App is installed (cached 10 minutes).
  async installations(): Promise<Installation[]> {
    let [at, cached] = this.installs;
    if (now() - at > 600) {
      const found = await this.call<{ id: number; account: { login: string } }[]>(
        'GET',
        '/app/installations?per_page=100',
        undefined,
        { auth: `Bearer ${this.jwt()}` },
      );
      cached = found.map((i) => ({ id: i.id, account: i.account.login }));
      at = now();
      this.installs = [at, cached];
    }
    return cached;
  }

  async token(installation: number): Promise<string> {
    let [tok, until] = this.tokens.get(installation) ?? ['', 0];
    if (now() > until - 300) {
      const r = await this.call<{ token: string; expires_at?: string }>(
        'POST',
        `/app/installations/${installation}/access_tokens`,
        undefined,
        { auth: `Bearer ${this.jwt()}` },
      );
      tok = r.token;
      until = r.expires_at ? epoch(r.expires_at) : now() + 3600;
      this.tokens.set(installation, [tok, until]);
    }
    return tok;
  }

  // The installation that covers owner/repo (by its account), or null.
  async installationFor(repo: string): Promise<number | null> {
    const owner = (repo.split('/')[0] ?? '').toLowerCase();
    return (await this.installations()).find((i) => i.account.toLowerCase() === owner)?.id ?? null;
  }

  // One REST call, signed with `installation`'s token when given.
  async call<T = unknown>(method: string, path: string, body?: unknown, opts: CallOptions = {}): Promise<T> {
    const auth = opts.installation === undefined ? (opts.auth ?? '') : `token ${await this.token(opts.installation)}`;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agentlab-companion',
      Authorization: auth,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const url = path.startsWith('http') ? path : API + path;
    const tries = method === 'GET' ? READ_TRIES : 1; // a write is never sent twice
    let raw = '';
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          let msg = res.statusText;
          try {
            msg = ((JSON.parse(text) as { message?: string }).message ?? '') || msg;
          } catch {
            // not JSON: the status text says it
          }
          throw new GitHubError(res.status, msg);
        }
        raw = await res.text();
        break;
      } catch (error) {
        if (error instanceof GitHubError || attempt >= tries) throw error; // the connection dropped every time
        await timing.sleep(attempt * 2000);
      }
    }
    return (raw ? (JSON.parse(raw) as unknown) : {}) as T;
  }

  // Every item of a paginated list (per_page=100), up to `limit`.
  async pages<T = unknown>(path: string, installation: number | null, limit = 3000): Promise<T[]> {
    const out: T[] = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; out.length < limit; page++) {
      const batch = await this.call<T[]>(
        'GET',
        `${path}${sep}per_page=100&page=${page}`,
        undefined,
        installation === null ? {} : { installation },
      );
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out.slice(0, limit);
  }

  // Who can be assigned in owner/repo: its collaborators, in practice.
  async assignees(repo: string, limit = 300): Promise<GithubUser[]> {
    const inst = await this.installationFor(repo);
    const found = await this.pages<{ login: string; avatar_url?: string }>(`/repos/${repo}/assignees`, inst, limit);
    return found.map((u) => ({ login: u.login, avatar: u.avatar_url ?? '' }));
  }

  // Every repo the App is installed on, as owner/repo.
  async repositories(limit = 1000): Promise<Repo[]> {
    const out: Repo[] = [];
    for (const inst of await this.installations()) {
      for (let page = 1; out.length < limit; page++) {
        const r = await this.call<{ repositories?: { full_name: string; private?: boolean }[] }>(
          'GET',
          `/installation/repositories?per_page=100&page=${page}`,
          undefined,
          { installation: inst.id },
        );
        const found = r.repositories ?? [];
        out.push(...found.map((x) => ({ name: x.full_name, private: Boolean(x.private) })));
        if (found.length < 100) break;
      }
    }
    return out.slice(0, limit);
  }

  async graphql<T = unknown>(query: string, installation: number, variables: Record<string, unknown> = {}): Promise<T> {
    const r = await this.call<{ data: T; errors?: { message?: string }[] }>(
      'POST',
      '/graphql',
      { query, variables },
      { installation },
    );
    if (r.errors?.length) {
      throw new GitHubError(
        200,
        r.errors
          .map((e) => e.message ?? '')
          .join('; ')
          .slice(0, 300),
      );
    }
    return r.data;
  }
}
