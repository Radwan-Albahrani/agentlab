// The watch's port onto the runs: what Docket or a run that moved on does to a call.
import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { NotWaiting } from '#backend/src/features/runs/errors.ts';
import type { RunsService } from '#backend/src/features/runs/index.ts';
import { fixRuns } from '#backend/src/features/watches/utils/fix-runs.ts';

const FIX = { id: 'fix-1', number: 123, repo: 'acme/api', title: 't', body: 'b', task: 'do it', url: '' };

const port = (runs: Partial<RunsService['Service']>) =>
  fixRuns(runs as RunsService['Service'], (work) => Effect.runPromise(work));

describe('the watch’s runs', () => {
  test('a fix is a followed run that always plans and leaves the merge to be asked', async () => {
    const seen: unknown[] = [];
    await port({
      startFollowed: (run) =>
        Effect.sync(() => {
          seen.push([run.runId, run.name, run.settings]);
        }),
    }).start(FIX);
    expect(seen).toEqual([['fix-1', 'Watch #123', { repo: 'acme/api', plans: 'always', merge: 'ask', rounds: 3 }]]);
  });

  test('an answer to a run that no longer waits changes nothing', async () => {
    const moved = port({ decide: () => Effect.fail(NotWaiting.of('it is not waiting')) });
    expect(await moved.answer('fix-1', 'plan', true).then(() => 'taken')).toBe('taken');
  });
});
