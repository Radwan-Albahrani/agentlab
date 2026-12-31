// Pull requests through the agent's own gh sign-in: every `gh pr` call and how its answer reads, for Docket's runs and
// the watches alike. A merge always pins the reviewed head, so a push that lands after the review is never merged.
import type { PrRef } from '@agentlab/core/pull-rules';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { Effect } from 'effect';

export type Checks = '' | 'running' | 'passing' | 'failing';

const pr = (p: PrRef): string[] => [String(p.number), '-R', p.repo];

export const pulls = {
  view: (p: PrRef, fields: readonly string[]): string[] => ['pr', 'view', ...pr(p), '--json', fields.join(',')],
  // out of draft: its review starts
  ready: (p: PrRef): string[] => ['pr', 'ready', ...pr(p)],
  // squashed, and only while `head` is its head commit: never a commit nobody checked
  merge: (p: PrRef, head: string): string[] => ['pr', 'merge', ...pr(p), '--squash', '--match-head-commit', head],
  diff: (p: PrRef): string[] => ['pr', 'diff', ...pr(p)],
};

export const records = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : []);

// `gh pr view --json` output as an object; undefined when it is not one.
export function viewed(out: string): Record<string, unknown> | undefined {
  let data: unknown;
  try {
    data = JSON.parse(out);
  } catch {
    return undefined;
  }
  return isRecord(data) ? data : undefined;
}

export interface PullState {
  state: string; // OPEN | MERGED | CLOSED
  ci: Checks;
  files: string[];
  draft: boolean;
  head: string; // its head commit
  failing: FailedCheck[]; // the checks that failed
}

export interface FailedCheck {
  name: string;
  url: string; // its run's page, where its log is
  workflow?: string | undefined; // two workflows may have a check of the same name
}

const PULL_FIELDS = ['state', 'statusCheckRollup', 'files', 'isDraft', 'headRefOid'];

// A pull request's state through `gh pr view`; undefined: gh refused it, or its answer is not one.
export function pullState<E>(
  gh: (argv: string[]) => Effect.Effect<{ code: number; out: string }, E>,
  pr: PrRef,
): Effect.Effect<PullState | undefined, E> {
  return gh(pulls.view(pr, PULL_FIELDS)).pipe(
    Effect.map((r) => {
      const data = r.code ? undefined : viewed(r.out);
      if (!data) return undefined;
      return {
        state: str(data['state']),
        ci: checksOf(data['statusCheckRollup']),
        files: records(data['files']).map((f) => str(f['path'])),
        draft: data['isDraft'] === true,
        head: str(data['headRefOid']),
        failing: failedChecks(data['statusCheckRollup']),
      };
    }),
  );
}

const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

const resultOf = (c: Record<string, unknown>): string =>
  (str(c['conclusion']) || str(c['state']) || str(c['status'])).toUpperCase();

// When a run of a check began; one still to start (gh gives year 1, or nothing) is the newest there is.
function startedAt(c: Record<string, unknown>): number {
  const at = Date.parse(str(c['startedAt']));
  if (at > 0) return at;
  return PASSED.has(resultOf(c)) || FAILED.has(resultOf(c)) ? 0 : Infinity;
}

// The workflow run a check run's page belongs to (0: not one of GitHub Actions'); a later run has a greater number.
const workflowRun = (c: Record<string, unknown>): number =>
  Number(/\/actions\/runs\/(\d+)\//.exec(str(c['detailsUrl']))?.[1] ?? 0);

// The checks of gh's statusCheckRollup as they stand: each check's newest run alone (by workflow and name, or a status's
// context), without those cancelled because a later run of their workflow replaced them.
function currentChecks(rollup: unknown): Record<string, unknown>[] {
  const all = records(rollup);
  const newest = new Map<unknown, Record<string, unknown>>();
  for (const c of all) {
    const name = str(c['name']) || str(c['context']);
    const key = name ? `${str(c['workflowName'])}\n${name}` : c;
    const known = newest.get(key);
    if (!known || startedAt(c) >= startedAt(known)) newest.set(key, c);
  }
  const replaced = (c: Record<string, unknown>): boolean =>
    resultOf(c) === 'CANCELLED' &&
    str(c['workflowName']) !== '' &&
    all.some(
      (o) => o['workflowName'] === c['workflowName'] && resultOf(o) !== 'SKIPPED' && workflowRun(o) > workflowRun(c),
    );
  return [...newest.values()].filter((c) => !replaced(c));
}

// The failed checks of gh's statusCheckRollup: a check run has a name and detailsUrl, a status context a context and
// targetUrl.
export function failedChecks(rollup: unknown): FailedCheck[] {
  return currentChecks(rollup)
    .filter((c) => FAILED.has(resultOf(c)))
    .map((c) => ({
      name: str(c['name']) || str(c['context']) || 'a check',
      url: str(c['detailsUrl']) || str(c['targetUrl']),
      ...(str(c['workflowName']) ? { workflow: str(c['workflowName']) } : {}),
    }));
}

// gh's statusCheckRollup as one: any check failed, else any not passed yet (running, or a result it doesn't know), else
// passing; '' with no checks.
export function checksOf(rollup: unknown): Checks {
  const results = currentChecks(rollup).map(resultOf);
  if (!results.length) return '';
  if (results.some((r) => FAILED.has(r))) return 'failing';
  if (results.some((r) => !PASSED.has(r))) return 'running';
  return 'passing';
}
