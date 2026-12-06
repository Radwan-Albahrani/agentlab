// Whether a PR is in production, model-free: its state and merge commit from GitHub, then the repository's production
// deploys (GitHub Deployments, an Actions workflow, Releases or tags through the agent's own GitHub sign-in, or a
// connected tool that lists deploys), newest first. A deploy counts when its commit contains the merge commit (GitHub
// compare: identical or ahead), so a deploy that ships several PRs counts; a newer one without it is a rollback.
import { trustOf, type Mcp } from './mcp.ts';
import { at, parsed } from './read.ts';
import type { ReleaseSignal } from './spec.ts';

export type Gh = (args: string[]) => Promise<{ code: number; out: string }>;

export interface PrInfo {
  title: string;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  mergeSha: string;
  files: string[];
  openedAt: number; // epoch s
  mergedAt: number; // epoch s, 0 unmerged
  review: '' | 'pending' | 'approved' | 'changes';
  checks: '' | 'pending' | 'passing' | 'failing';
  author: string; // its author's login
  draft: boolean;
  head: string; // its head commit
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

const FIELDS =
  'title,url,state,mergeCommit,files,createdAt,mergedAt,reviewDecision,statusCheckRollup,author,isDraft,headRefOid';

// The PR's checks as one: any failing, else any still running, else passing ('' with none).
function checksOf(rollup: unknown): PrInfo['checks'] {
  const each = list(rollup).map((c) => s(c['conclusion']) || s(c['state']) || s(c['status']));
  if (!each.length) return '';
  if (each.some((c) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(c))) return 'failing';
  if (each.some((c) => !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c))) return 'pending';
  return 'passing';
}

export async function prInfo(gh: Gh, repo: string, number: number): Promise<PrInfo> {
  const r = await gh(['pr', 'view', String(number), '-R', repo, '--json', FIELDS]);
  if (r.code) throw new Error(`GitHub did not show ${repo}#${number}: ${r.out.slice(0, 200)}`);
  const got = JSON.parse(r.out) as Record<string, unknown>;
  const state = s(got['state']);
  const merge = got['mergeCommit'] as { oid?: unknown } | null;
  const decision = s(got['reviewDecision']);
  return {
    title: s(got['title']),
    url: s(got['url']),
    state: state === 'MERGED' || state === 'CLOSED' ? state : 'OPEN',
    mergeSha: s(merge?.oid),
    files: list(got['files']).map((f) => s(f['path'])),
    openedAt: epoch(got['createdAt']),
    mergedAt: epoch(got['mergedAt']),
    review:
      decision === 'APPROVED'
        ? 'approved'
        : decision === 'CHANGES_REQUESTED'
          ? 'changes'
          : decision === 'REVIEW_REQUIRED'
            ? 'pending'
            : '',
    checks: checksOf(got['statusCheckRollup']),
    author: s((got['author'] as { login?: unknown } | null)?.login),
    draft: got['isDraft'] === true,
    head: s(got['headRefOid']),
  };
}

// The PR's diff for the exploration, cut to `max` characters.
export async function prDiff(gh: Gh, repo: string, number: number, max = 60_000): Promise<string> {
  const r = await gh(['pr', 'diff', String(number), '-R', repo]);
  if (r.code) return '';
  return r.out.length > max ? `${r.out.slice(0, max)}\n… (cut: the diff goes on)` : r.out;
}

// The repository's newest production deploys by its signal, newest first.
// The release signal names a connected tool code may not call (gone, not approved, or marked as changing things).
export class SignalRefused extends Error {}

// Whether the owner approved a connected tool for code to call (store.ts approvedTool).
export type Approved = (server: string, tool: string) => boolean;

export async function deploys(
  gh: Gh,
  mcp: Mcp,
  repo: string,
  signal: ReleaseSignal,
  approved: Approved,
): Promise<Deploy[]> {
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
      // newest by commit date (the REST tags list is in name order, so a busy repository's newest could be missed)
      const [owner, name] = repo.split('/');
      const r = await gh([
        'api',
        'graphql',
        '-f',
        `query=query($owner:String!,$name:String!,$prefix:String!){repository(owner:$owner,name:$name){refs(refPrefix:"refs/tags/",query:$prefix,first:${DEPLOYS},orderBy:{field:TAG_COMMIT_DATE,direction:DESC}){nodes{name target{...on Commit{oid committedDate} ...on Tag{target{...on Commit{oid committedDate}}}}}}}}`,
        '-f',
        `owner=${owner ?? ''}`,
        '-f',
        `name=${name ?? ''}`,
        '-f',
        `prefix=${signal.prefix}`,
      ]);
      if (r.code) throw new Error(`GitHub refused the tags of ${repo}: ${r.out.slice(0, 200)}`);
      const nodes = (JSON.parse(r.out) as { data?: { repository?: { refs?: { nodes?: unknown } } } }).data?.repository
        ?.refs?.nodes;
      return list(nodes)
        .filter((t) => s(t['name']).startsWith(signal.prefix))
        .map((t) => {
          const target = t['target'] as { oid?: unknown; committedDate?: unknown; target?: unknown } | undefined;
          const commit = (target?.oid ? target : target?.target) as
            { oid?: unknown; committedDate?: unknown } | undefined;
          return { sha: s(commit?.oid), at: epoch(commit?.committedDate), label: `tag ${s(t['name'])}` };
        })
        .filter((d) => d.sha)
        .sort((a, b) => b.at - a.at);
    }
    case 'mcp': {
      // looked at on every poll: a tool its server now marks as one that changes things is never called
      const tool = (await mcp.tools(signal.server)).find((t) => t.name === signal.tool);
      const trust = tool ? trustOf(tool, approved(signal.server, signal.tool)) : 'missing';
      const { server, tool: name } = signal;
      if (trust === 'missing') throw new SignalRefused(`${server} has no tool ${name}`);
      if (trust === 'refused') throw new SignalRefused(`${server} marks ${name} as one that changes things`);
      if (trust === 'asks') throw new SignalRefused(`${server}/${name} is not approved`);
      const doc = parsed(await mcp.call(signal.server, signal.tool, signal.args), 'json');
      const rows = at(doc, signal.rows);
      return list(rows)
        .map((r) => ({ sha: s(at(r, signal.sha)), at: epoch(at(r, signal.at)), label: `${signal.server} deploy` }))
        .filter((d) => d.sha)
        .sort((a, b) => b.at - a.at);
    }
  }
}

// Whether the deployed commit contains the merge commit. GitHub not answering throws: only its "behind" or "diverged"
// says no (a rate limit is not a rollback).
export async function contains(gh: Gh, repo: string, merge: string, deployed: string): Promise<boolean> {
  if (!merge || !deployed) return false;
  if (merge === deployed) return true;
  const r = await gh(['api', `repos/${repo}/compare/${merge}...${deployed}`, '--jq', '.status']);
  const status = r.out.trim();
  if (r.code || !['identical', 'ahead', 'behind', 'diverged'].includes(status))
    throw new Error(`GitHub did not compare ${deployed.slice(0, 7)} with the merge: ${r.out.slice(0, 200)}`);
  return status === 'identical' || status === 'ahead';
}

const RELEASE_LOOKBACK = 10; // deploys looked back through for the first one with the merge

// What production shows for the merge commit, given whether the watch already saw it released.
export async function releaseSeen(
  gh: Gh,
  mcp: Mcp,
  repo: string,
  signal: ReleaseSignal,
  merge: string,
  released: boolean,
  approved: Approved,
): Promise<ReleaseSeen> {
  const found = await deploys(gh, mcp, repo, signal, approved);
  const newest = found[0];
  if (!newest) return { kind: 'waiting', saw: 'no production deploy yet' };
  const has = await contains(gh, repo, merge, newest.sha);
  if (released) {
    return has
      ? { kind: 'redeployed', label: newest.label }
      : { kind: 'rolled_back', at: newest.at, label: newest.label };
  }
  if (has) {
    // live since the oldest deploy with it, not the newest: the window starts when production first ran it
    let first = newest;
    for (const older of found.slice(1, RELEASE_LOOKBACK)) {
      if (!(await contains(gh, repo, merge, older.sha))) break;
      first = older;
    }
    return { kind: 'released', at: first.at, label: first.label };
  }
  return { kind: 'waiting', saw: `newest is ${newest.label} (${newest.sha.slice(0, 7)}), without it` };
}

// When the PR counts as live, in words for "I'll know it's live when …".
export function signalWords(signal: ReleaseSignal): string {
  switch (signal.kind) {
    case 'github-deployment':
      return `a GitHub deployment to ${signal.environment} succeeds`;
    case 'workflow':
      return `the ${signal.workflow} workflow succeeds on ${signal.branch}`;
    case 'github-release':
      return 'a GitHub release ships it';
    case 'tag':
      return signal.prefix ? `a tag starting ${signal.prefix} ships it` : 'a new tag ships it';
    case 'mcp':
      return `${signal.server} lists a deploy with it`;
  }
}
