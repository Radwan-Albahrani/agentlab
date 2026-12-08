// Pull requests through the agent's own gh sign-in: every `gh pr` call and how its answer reads, for Docket's runs and
// the watches alike. A merge always pins the reviewed head, so a push that lands after the review is never merged.
export interface PullRef {
  repo: string;
  number: number;
}

export type Checks = '' | 'running' | 'passing' | 'failing';

export const pulls = {
  view: (pr: PullRef, fields: readonly string[]): string[] => [
    'pr',
    'view',
    String(pr.number),
    '-R',
    pr.repo,
    '--json',
    fields.join(','),
  ],
  ready: (pr: PullRef): string[] => ['pr', 'ready', String(pr.number), '-R', pr.repo],
  merge: (pr: PullRef, head: string): string[] => [
    'pr',
    'merge',
    String(pr.number),
    '-R',
    pr.repo,
    '--squash',
    '--match-head-commit',
    head,
  ],
  diff: (pr: PullRef): string[] => ['pr', 'diff', String(pr.number), '-R', pr.repo],
};

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

export const records = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object') : [];

// `gh pr view --json` output as an object; undefined when it is not one.
export function viewed(out: string): Record<string, unknown> | undefined {
  let data: unknown;
  try {
    data = JSON.parse(out);
  } catch {
    return undefined;
  }
  return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
}

// The PR's checks as one: any failing, else any not yet passed, else passing ('' with none).
export function checksOf(rollup: unknown): Checks {
  const each = records(rollup).map((c) =>
    (text(c['conclusion']) || text(c['state']) || text(c['status'])).toUpperCase(),
  );
  if (!each.length) return '';
  if (each.some((c) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(c))) return 'failing';
  if (each.some((c) => !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c))) return 'running';
  return 'passing';
}
