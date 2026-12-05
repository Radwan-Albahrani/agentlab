// CI for the dependency job: origin/main fetched and checked out, a candidate set committed (signed) on main plus the
// accepted overlay as a deps/* branch, pushed to GitHub, and decided by the CI workflow's run on that commit (its ci-ok
// job needs every other), job kind by job kind. git and gh run with a home of their own (`[updates] deps_git_home`):
// its git config signs and its gh sign-in pushes and reads the runs.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Host } from '../context.ts';
import type { RunOptions } from '../run.ts';
import type { JobResult } from './machine.ts';

export type CiStatus =
  | { state: 'pending'; url: string }
  | { state: 'passed'; url: string; jobs: JobResult[] }
  | { state: 'failed'; url: string; log: string; jobs: JobResult[] };

export type Pushed = { ok: true } | { ok: false; reason: string };

export interface Ci {
  main(): Promise<string>; // origin/main fetched: its commit
  checkout(sha: string, dir: string): Promise<void>; // the commit's tree written into `dir`
  // `files` (a folder of dependency files, at their paths in the repo) committed, signed, on `parent`: its commit
  commit(files: string, parent: string, message: string): Promise<string>;
  push(sha: string, branch: string): Promise<Pushed>;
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

// oxlint's "x rule: message" and its ",-[path:line:col]", a type error, a failed test, an error line
const SAYS_WHY = [/^\s*[x×] [\w-]*\(?[\w-]+\)?: /, /^\s*,-\[.+:\d+:\d+\]/, /^\s*\(fail\) /, /\bFAIL\b|✗/, /\berror\b/i];

// A CI job's log cut to what says why: its failed tests, lint findings and errors (timestamps dropped), else its last
// lines.
export function whyFailed(log: string): string {
  const lines = log.split('\n').map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '').trimEnd());
  const said = lines.filter((l) => SAYS_WHY.some((r) => r.test(l)) && !l.startsWith('##['));
  return (said.length ? said.slice(0, 40) : lines.filter(Boolean).slice(-60)).join('\n');
}

// The code a failed check points at, as "path:line message": oxlint's findings and type errors, in the log's order.
export function problems(log: string): string[] {
  const lines = log.split('\n').map((l) => l.trim());
  const out: string[] = [];
  for (const [i, l] of lines.entries()) {
    const lint = /^[x×] (?:[\w-]+\()?([\w-]+)\)?: (.+)$/.exec(l);
    if (lint) {
      const at = lines
        .slice(i + 1, i + 4)
        .map((n) => /^,-\[(.+?):(\d+):\d+\]/.exec(n))
        .find(Boolean);
      out.push(`${at ? `${at[1]}:${at[2]} ` : ''}${lint[2]} (${lint[1]})`);
      continue;
    }
    const typed = /^(.+?)[(:](\d+)[,:]\d+\)?:? -? ?error (TS\d+): (.+)$/.exec(l);
    if (typed) out.push(`${typed[1]}:${typed[2]} ${typed[4]} (${typed[3]})`);
  }
  return out;
}

const ciRuns = (raw: unknown): { id: number; url: string; status: string; conclusion: string | null }[] => {
  const runs = (raw as { workflow_runs?: unknown[] }).workflow_runs ?? [];
  return runs
    .map((r) => r as { id?: number; html_url?: string; path?: string; status?: string; conclusion?: string | null })
    .filter((r) => r.path === WORKFLOW && typeof r.id === 'number')
    .map((r) => ({ id: r.id ?? 0, url: r.html_url ?? '', status: r.status ?? '', conclusion: r.conclusion ?? null }))
    .sort((a, b) => b.id - a.id);
};

// A job's result: green, red (failed, cancelled, timed out), or not run (skipped as unaffected).
const resultOf = (conclusion: string | null): boolean | null => {
  if (conclusion === 'success') return true;
  if (conclusion === 'skipped' || conclusion === null) return null;
  return false;
};

// A job's kind, as CI-Job lines name it (scripts/ci/affected.ts reads them): its shard counter dropped, so
// "tests (1/2)" is tests and "lint (workspace 3/6)" is lint (workspace); "image (apps/gate)" is its own.
export function jobKind(name: string): string {
  return name.replace(/ \((?:(.*?) )?\d+\/\d+\)$/, (_, part?: string) => (part ? ` (${part})` : ''));
}

const RANK = (ok: boolean | null): number => (ok === false ? 2 : ok === null ? 1 : 0);

// The jobs by kind: red when any of its shards is, else not run when any did not run; linked to that shard.
export function byKind(jobs: readonly JobResult[]): JobResult[] {
  const kinds = new Map<string, JobResult>();
  for (const job of jobs) {
    const kind = jobKind(job.name);
    const was = kinds.get(kind);
    if (!was || RANK(job.ok) > RANK(was.ok)) kinds.set(kind, { ...job, name: kind });
  }
  return [...kinds.values()];
}

export function githubCi(host: Host, opts: { repo: string; home: string; gitDir: string }): Ci {
  const remote = `https://github.com/${opts.repo}.git`;
  const env = {
    HOME: opts.home,
    GIT_DIR: opts.gitDir,
    GIT_INDEX_FILE: join(opts.gitDir, 'deps-index'),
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
    main: async () => {
      if (!existsSync(join(opts.gitDir, 'HEAD'))) await git(['init', '--bare', '--quiet', opts.gitDir]);
      await git(['fetch', '--quiet', '--depth=1', '--no-tags', remote, 'refs/heads/main']);
      return git(['rev-parse', 'FETCH_HEAD']);
    },
    checkout: async (sha, dir) => {
      rmSync(env.GIT_INDEX_FILE, { force: true });
      await git(['read-tree', sha]);
      await git([`--work-tree=${dir}`, 'checkout-index', '--all', '--force']);
    },
    commit: async (files, parent, message) => {
      rmSync(env.GIT_INDEX_FILE, { force: true });
      await git(['read-tree', parent]);
      const rels = filesIn(files);
      const shas = (await git(['hash-object', '-w', '--', ...rels.map((r) => join(files, r))])).split('\n');
      const info = rels.map((r, i) => `100644 ${shas[i] ?? ''}\t${r}\n`).join('');
      await git(['update-index', '--add', '--index-info'], { stdin: info });
      const tree = await git(['write-tree']);
      // -S: signed with the home's signing key; a home that can't sign fails here, never pushes unsigned
      return git(['commit-tree', '-S', '-p', parent, '-m', message, tree]);
    },
    push: async (sha, branch) => {
      try {
        await git(['push', '--quiet', remote, `+${sha}:refs/heads/${branch}`]);
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: (error as Error).message };
      }
    },
    status: async (sha) => {
      const [run] = ciRuns(JSON.parse(await api(`repos/${opts.repo}/actions/runs?head_sha=${sha}&per_page=30`)));
      if (run?.status !== 'completed') return { state: 'pending', url: run?.url ?? '' };
      const raw = JSON.parse(await api(`repos/${opts.repo}/actions/runs/${run.id}/jobs?per_page=100`)) as {
        jobs?: { id: number; name: string; conclusion: string | null; html_url?: string }[];
      };
      const listed = (raw.jobs ?? []).filter((j) => j.name !== GATE_JOB);
      const jobs = byKind(
        listed.map((j) => ({ name: j.name, ok: resultOf(j.conclusion), url: j.html_url ?? run.url })),
      );
      if (run.conclusion === 'success') return { state: 'passed', url: run.url, jobs };
      const failed = listed.filter((j) => resultOf(j.conclusion) === false);
      const first = failed[0];
      let lines = '';
      if (first) {
        try {
          lines = whyFailed(await api(`repos/${opts.repo}/actions/jobs/${first.id}/logs`));
        } catch (error) {
          lines = `(its log could not be read: ${(error as Error).message})`;
        }
      }
      const names = failed.map((j) => j.name).join(', ') || `the run (${run.conclusion ?? 'no conclusion'})`;
      // a red run with no red job of its own (cancelled before any ran): the run itself is what failed
      const red = jobs.some((j) => j.ok === false) ? jobs : [...jobs, { name: names, ok: false, url: run.url }];
      return {
        state: 'failed',
        url: run.url,
        log: [`CI run: ${run.url}`, `failed job: ${names}`, lines].join('\n'),
        jobs: red,
      };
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
