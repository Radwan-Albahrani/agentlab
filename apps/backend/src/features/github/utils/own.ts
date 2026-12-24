// The agent's own `gh` sign-in as a `GitHub`, so a review is posted as its person by the same code the companion's App
// runs. It has no installations or App tokens: those calls are the App's alone.
import { isRecord } from '@agentlab/platform/utils/json';
import type { GitHub } from '@/features/github/app.client.ts';
import { GitHubError } from '@/features/github/errors.ts';

export type GhRun = (args: string[], input?: string) => Promise<{ code: number; out: string }>;

// Hidden in every comment posted this way: how a later review knows its own earlier ones.
export const OWN_MARK = '<!-- agentlab-review -->';

// What `gh api` answered; a refusal as GitHub's status and message.
function answer(got: { code: number; out: string }): unknown {
  let body: unknown;
  try {
    body = got.out ? JSON.parse(got.out) : {};
  } catch {
    body = undefined;
  }
  if (got.code === 0 && body !== undefined) return body;
  const said = isRecord(body) ? body : {};
  const status = Number(said['status']) || Number(/HTTP (\d{3})/.exec(got.out)?.[1]) || 0;
  const detail = typeof said['message'] === 'string' ? said['message'] : got.out.slice(0, 300);
  throw new GitHubError({ status, detail });
}

export function ownGitHub(gh: GhRun): GitHub {
  const none = (what: string) => (): Promise<never> =>
    Promise.reject(new GitHubError({ status: 0, detail: `${what} needs a GitHub App` }));
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const input = body === undefined ? [] : ['--input', '-'];
    const got = await gh(['api', '-X', method, path, ...input], body === undefined ? undefined : JSON.stringify(body));
    return answer(got) as T;
  };
  let login = '';
  return {
    mark: OWN_MARK,
    // the signed-in person's login, where the App has its slug
    slug: async () => (login ||= (await call<{ login: string }>('GET', 'user')).login),
    installationFor: () => Promise.resolve(0),
    call,
    pages: async <T>(path: string, _installation: number | null, limit = 3000): Promise<T[]> => {
      const out: T[] = [];
      for (let page = 1; out.length < limit; page++) {
        const got = await call<T[]>('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
        out.push(...got);
        if (got.length < 100) break;
      }
      return out.slice(0, limit);
    },
    graphql: async <T>(query: string, _installation: number, variables: Record<string, unknown> = {}): Promise<T> => {
      const got = await call<{ data: T; errors?: { message?: string }[] }>('POST', 'graphql', { query, variables });
      if (got.errors?.length)
        throw new GitHubError({
          status: 200,
          detail: got.errors
            .map((e) => e.message ?? '')
            .join('; ')
            .slice(0, 300),
        });
      return got.data;
    },
    installations: none('listing installations'),
    token: none('a token'),
    assignees: none('listing assignees'),
    repositories: none('listing repositories'),
  };
}
