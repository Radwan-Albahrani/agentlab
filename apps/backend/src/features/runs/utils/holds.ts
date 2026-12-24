// What an issue or its run waits on that only the agent's owner decides, which no agent's action gets past.
import { isRunning } from '@/core/utils/docket-runs.ts';
import type { IssueRow } from '@/features/issues/index.ts';
import type { RunRow } from './rows.ts';

// In words for the agent ('' : nothing).
export function ownersHold(issue: Pick<IssueRow, 'start'>, run: RunRow | undefined): string {
  if (issue.start?.state === 'ask') return 'It waits for your owner’s Start: they decide.';
  if (!isRunning(run)) return '';
  if (run.ask?.kind === 'stop') return 'Your owner is asked whether to stop it: they decide.';
  return run.mergeAt ? 'Your owner OK’d its merge: only they undo it.' : '';
}
