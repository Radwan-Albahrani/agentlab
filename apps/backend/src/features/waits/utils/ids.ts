// The wait of one failed try of a run's worktree setup (T3 retries the same run).
export const setupKey = (s: { run: string; failed: number }): string => `${s.run}:setup:${String(s.failed)}`;
// The id of a stopped run's resume job: one job each.
export const jobId = (run: string): string => `resume-${run.replaceAll(':', '_')}`;
