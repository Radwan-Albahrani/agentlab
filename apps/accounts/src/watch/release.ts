// Whether a PR is in production, model-free: its state and merge commit from GitHub, then the repository's production
// deploys (GitHub Deployments, an Actions workflow, Releases or tags through the agent's own GitHub sign-in, or a
// connected tool that lists deploys), newest first. A deploy counts when its commit contains the merge commit (GitHub
// compare: identical or ahead), so a deploy that ships several PRs counts; a newer one without it is a rollback.
import type { Mcp } from './mcp.ts';
import { at, parsed } from './read.ts';
import type { ReleaseSignal } from './spec.ts';

export type Gh = (args: string[]) => Promise<{ code: number; out: string }>;

export interface PrInfo {
  title: string;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  mergeSha: string;
  files: string[];
}

export interface Deploy {
  sha: string;
  at: number; // epoch s it finished
  label: string; // what it is, in words: "deployment 812 to production"
}

export type ReleaseSeen =
  | { kind: 'released'; at: number; label: string }
  | { kind: 'rolled_back'; at: number; label: string }
  | { kind: 'redeployed'; label: string }
  | { kind: 'waiting'; saw: string }; // what it last saw, for the card

const DEPLOYS = 8; // the newest deploys looked at

async function api(gh: Gh, path: string): Promise<unknown> {
  const r = await gh(['api', '-H', 'Accept: application/vnd.github+json', path]);
  if (r.code) throw new Error(`GitHub refused ${path.split('?')[0] ?? path}: ${r.out.slice(0, 200)}`);
  return JSON.parse(r.out) as unknown;
}

const list = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object') : [];
const s = (v: unknown): string => (typeof v === 'string' ? v : '');

function epoch(v: unknown): number {
  if (typeof v === 'number') return v > 1e12 ? v / 1000 : v;
  const t = Date.parse(s(v));
  return Number.isFinite(t) ? t / 1000 : 0;
}

// `owner/repo#123` or a PR link -> its repository and number.
export function prRef(text: string): { repo: string; number: number } | undefined {
  const link = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(text);
  const short = /^\s*([\w.-]+\/[\w.-]+)#(\d+)\s*$/.exec(text);
  const m = link ?? short;
  return m?.[1] && m[2] ? { repo: m[1], number: Number(m[2]) } : undefined;
}

export async function prInfo(gh: Gh, repo: string, number: number): Promise<PrInfo> {
  const r = await gh(['pr', 'view', String(number), '-R', repo, '--json', 'title,url,state,mergeCommit,files']);
  if (r.code) throw new Error(`GitHub did not show ${repo}#${number}: ${r.out.slice(0, 200)}`);
  const got = JSON.parse(r.out) as Record<string, unknown>;
  const state = s(got['state']);
  const merge = got['mergeCommit'] as { oid?: unknown } | null;
  return {
    title: s(got['title']),
    url: s(got['url']),
    state: state === 'MERGED' || state === 'CLOSED' ? state : 'OPEN',
    mergeSha: s(merge?.oid),
    files: list(got['files']).map((f) => s(f['path'])),
  };
}

// The PR's diff for the exploration, cut to `max` characters.
export async function prDiff(gh: Gh, repo: string, number: number, max = 60_000): Promise<string> {
  const r = await gh(['pr', 'diff', String(number), '-R', repo]);
  if (r.code) return '';
  return r.out.length > max ? `${r.out.slice(0, max)}\n… (cut: the diff goes on)` : r.out;
}

// The repository's newest production deploys by its signal, newest first.
export async function deploys(gh: Gh, mcp: Mcp, repo: string, signal: ReleaseSignal): Promise<Deploy[]> {
  switch (signal.kind) {
    case 'github-deployment': {
      const env = encodeURIComponent(signal.environment);
      const found = list(await api(gh, `repos/${repo}/deployments?environment=${env}&per_page=${DEPLOYS}`));
      const out: Deploy[] = [];
      for (const d of found) {
        const statuses = list(await api(gh, `repos/${repo}/deployments/${String(d['id'])}/statuses?per_page=1`));
        const last = statuses[0];
        if (last && s(last['state']) === 'success') {
          out.push({
            sha: s(d['sha']),
            at: epoch(last['created_at']),
            label: `deployment ${String(d['id'])} to ${signal.environment}`,
          });
        }
      }
      return out;
    }
    case 'workflow': {
      const wf = encodeURIComponent(signal.workflow);
      const branch = encodeURIComponent(signal.branch);
      const got = (await api(
        gh,
        `repos/${repo}/actions/workflows/${wf}/runs?branch=${branch}&status=success&per_page=${DEPLOYS}`,
      )) as {
        workflow_runs?: unknown;
      };
      return list(got.workflow_runs).map((r) => ({
        sha: s(r['head_sha']),
        at: epoch(r['updated_at']),
        label: `${signal.workflow} run ${String(r['run_number'] ?? r['id'])}`,
      }));
    }
    case 'github-release': {
      const found = list(await api(gh, `repos/${repo}/releases?per_page=${DEPLOYS}`)).filter(
        (r) => r['draft'] !== true && r['prerelease'] !== true,
      );
      const out: Deploy[] = [];
      for (const r of found) {
        const commit = (await api(gh, `repos/${repo}/commits/${encodeURIComponent(s(r['tag_name']))}`)) as {
          sha?: unknown;
        };
        out.push({ sha: s(commit.sha), at: epoch(r['published_at']), label: `release ${s(r['tag_name'])}` });
      }
      return out;
    }
    case 'tag': {
      const tags = list(await api(gh, `repos/${repo}/tags?per_page=30`))
        .filter((t) => s(t['name']).startsWith(signal.prefix))
        .slice(0, DEPLOYS);
      const out: Deploy[] = [];
      for (const t of tags) {
        const sha = s((t['commit'] as { sha?: unknown } | undefined)?.sha);
        const commit = (await api(gh, `repos/${repo}/commits/${sha}`)) as {
          commit?: { committer?: { date?: unknown } };
        };
        out.push({ sha, at: epoch(commit.commit?.committer?.date), label: `tag ${s(t['name'])}` });
      }
      return out.sort((a, b) => b.at - a.at);
    }
    case 'mcp': {
      const doc = parsed(await mcp.call(signal.server, signal.tool, signal.args), 'json');
      const rows = at(doc, signal.rows);
      return list(rows)
        .map((r) => ({ sha: s(at(r, signal.sha)), at: epoch(at(r, signal.at)), label: `${signal.server} deploy` }))
        .filter((d) => d.sha);
    }
  }
}

// Whether the deployed commit contains the merge commit.
export async function contains(gh: Gh, repo: string, merge: string, deployed: string): Promise<boolean> {
  if (!merge || !deployed) return false;
  if (merge === deployed) return true;
  const r = await gh(['api', `repos/${repo}/compare/${merge}...${deployed}`, '--jq', '.status']);
  return r.code === 0 && ['identical', 'ahead'].includes(r.out.trim());
}

// What production shows for the merge commit, given whether the watch already saw it released.
export async function releaseSeen(
  gh: Gh,
  mcp: Mcp,
  repo: string,
  signal: ReleaseSignal,
  merge: string,
  released: boolean,
): Promise<ReleaseSeen> {
  const found = await deploys(gh, mcp, repo, signal);
  const newest = found[0];
  if (!newest) return { kind: 'waiting', saw: 'no production deploy yet' };
  const has = await contains(gh, repo, merge, newest.sha);
  if (released) {
    return has
      ? { kind: 'redeployed', label: newest.label }
      : { kind: 'rolled_back', at: newest.at, label: newest.label };
  }
  if (has) return { kind: 'released', at: newest.at, label: newest.label };
  return { kind: 'waiting', saw: `newest is ${newest.label} (${newest.sha.slice(0, 7)}), without it` };
}

// The signal in words, for the card.
export function signalWords(signal: ReleaseSignal): string {
  switch (signal.kind) {
    case 'github-deployment':
      return `GitHub deployments to ${signal.environment}`;
    case 'workflow':
      return `the ${signal.workflow} workflow on ${signal.branch}`;
    case 'github-release':
      return 'GitHub releases';
    case 'tag':
      return signal.prefix ? `tags starting ${signal.prefix}` : 'new tags';
    case 'mcp':
      return `deploys listed by ${signal.server}`;
  }
}
