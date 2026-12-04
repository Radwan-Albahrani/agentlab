// CI for the dependency job: a candidate set is committed (signed) on the release's commit as a deps/* branch, pushed to
// GitHub, and decided by the CI workflow's run on that commit (its ci-ok job needs every other). git and gh run with a
// home of their own (`[updates] deps_git_home`): its git config signs and its gh sign-in pushes and reads the runs.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Host } from '../context.ts';
import type { RunOptions } from '../run.ts';

export type CiStatus =
  { state: 'pending'; url: string } | { state: 'passed'; url: string } | { state: 'failed'; url: string; log: string };

export type Pushed = { ok: true; sha: string } | { ok: false; reason: string };

export interface Ci {
  // `files` (a folder of dependency files, at their paths in the repo) committed on `base` and pushed as `branch`
  push(files: string, base: string, branch: string, message: string): Promise<Pushed>;
  status(sha: string): Promise<CiStatus>;
  remove(branch: string): Promise<void>;
}

export const WORKFLOW = '.github/workflows/ci.yml';
export const GATE_JOB = 'ci-ok';
const GIT_MS = 10 * 60_000;

// owner/name from a GitHub remote URL (https or ssh); undefined for anything else.
export function githubRepo(url: string): string | undefined {
  const m = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m?.[1];
}

function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort();
}

// A CI job's log cut to what says why: its failed tests and errors (timestamps dropped), else its last lines.
export function whyFailed(log: string): string {
  const lines = log.split('\n').map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '').trimEnd());
  const said = lines.filter(
    (l) => (/^\s*\(fail\) |\bFAIL\b|✗/.test(l) || /\berror\b/i.test(l)) && !l.startsWith('##[group]'),
  );
  return (said.length ? said.slice(0, 40) : lines.filter(Boolean).slice(-60)).join('\n');
}

const ciRuns = (raw: unknown): { id: number; url: string; status: string; conclusion: string | null }[] => {
  const runs = (raw as { workflow_runs?: unknown[] }).workflow_runs ?? [];
  return runs
    .map((r) => r as { id?: number; html_url?: string; path?: string; status?: string; conclusion?: string | null })
    .filter((r) => r.path === WORKFLOW && typeof r.id === 'number')
    .map((r) => ({ id: r.id ?? 0, url: r.html_url ?? '', status: r.status ?? '', conclusion: r.conclusion ?? null }))
    .sort((a, b) => b.id - a.id);
};

export function githubCi(host: Host, opts: { repo: string; home: string; gitDir: string }): Ci {
  const remote = `https://github.com/${opts.repo}.git`;
  const index = join(opts.gitDir, 'deps-index');
  const env = {
    HOME: opts.home,
    GIT_DIR: opts.gitDir,
    GIT_INDEX_FILE: index,
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = async (args: string[], more: RunOptions = {}): Promise<string> => {
    const ran = await host.run(['git', ...args], { env, timeoutMs: GIT_MS, ...more });
    if (ran.code !== 0) throw new Error(`git ${args[0] ?? ''}: ${ran.out.trim().split('\n').slice(-3).join(' ')}`);
    return ran.out.trim();
  };
  const api = async (path: string): Promise<string> => {
    const ran = await host.run(['gh', 'api', path], { env: { HOME: opts.home }, timeoutMs: 120_000 });
    if (ran.code !== 0) throw new Error(`gh api ${path}: ${ran.out.trim().slice(-300)}`);
    return ran.out;
  };
  return {
    push: async (files, base, branch, message) => {
      try {
        if (!existsSync(join(opts.gitDir, 'HEAD'))) await git(['init', '--bare', '--quiet', opts.gitDir]);
        await git(['fetch', '--quiet', '--depth=1', '--no-tags', remote, base]);
        rmSync(index, { force: true });
        await git(['read-tree', base]);
        const rels = filesIn(files);
        const shas = (await git(['hash-object', '-w', '--', ...rels.map((r) => join(files, r))])).split('\n');
        const info = rels.map((r, i) => `100644 ${shas[i] ?? ''}\t${r}\n`).join('');
        await git(['update-index', '--add', '--index-info'], { stdin: info });
        const tree = await git(['write-tree']);
        // -S: signed with the home's signing key; a home that can't sign fails here, never pushes unsigned
        const sha = await git(['commit-tree', '-S', '-p', base, '-m', message, tree]);
        await git(['push', '--quiet', remote, `+${sha}:refs/heads/${branch}`]);
        return { ok: true, sha };
      } catch (error) {
        return { ok: false, reason: (error as Error).message };
      }
    },
    status: async (sha) => {
      const [run] = ciRuns(JSON.parse(await api(`repos/${opts.repo}/actions/runs?head_sha=${sha}&per_page=30`)));
      if (run?.status !== 'completed') return { state: 'pending', url: run?.url ?? '' };
      if (run.conclusion === 'success') return { state: 'passed', url: run.url };
      const raw = JSON.parse(await api(`repos/${opts.repo}/actions/runs/${run.id}/jobs?per_page=100`)) as {
        jobs?: { id: number; name: string; conclusion: string | null }[];
      };
      const failed = (raw.jobs ?? []).filter(
        (j) => j.name !== GATE_JOB && j.conclusion !== null && !['success', 'skipped'].includes(j.conclusion),
      );
      const first = failed[0];
      let lines = '';
      if (first) {
        try {
          lines = whyFailed(await api(`repos/${opts.repo}/actions/jobs/${first.id}/logs`));
        } catch (error) {
          lines = `(its log could not be read: ${(error as Error).message})`;
        }
      }
      const jobs = failed.map((j) => j.name).join(', ') || `the run (${run.conclusion ?? 'no conclusion'})`;
      return { state: 'failed', url: run.url, log: [`CI run: ${run.url}`, `failed job: ${jobs}`, lines].join('\n') };
    },
    remove: async (branch) => {
      await git(['push', '--quiet', remote, '--delete', `refs/heads/${branch}`]);
    },
  };
}

// The CI the job pushes to: the checkout's GitHub origin, with git and gh from `home`; or why there is none.
export async function ciOf(host: Host, home: string, checkout: string, gitDir: string): Promise<Ci | string> {
  if (!home) {
    return 'no home to push from: set [updates] deps_git_home (or enable [host_agent]) to a home whose git signs commits and whose gh is signed in';
  }
  const origin = await host.run(['git', '-C', checkout, 'remote', 'get-url', 'origin']);
  const repo = origin.code === 0 ? githubRepo(origin.out) : undefined;
  if (!repo) return `${checkout} has no GitHub origin to push to`;
  return githubCi(host, { repo, home, gitDir });
}
