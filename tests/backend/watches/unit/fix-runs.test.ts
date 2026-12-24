// The watch's port onto the runs: what Docket or a run that moved on does to a call.
import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { LinkDown, NotWaiting } from '#backend/src/features/runs/errors.ts';
import type { RunsService } from '#backend/src/features/runs/index.ts';
import { fixRuns } from '#backend/src/features/watches/utils/fix-runs.ts';

const FIX = { id: 'fix-1', number: 123, repo: 'acme/api', title: 't', body: 'b', task: 'do it', url: '' };

const port = (runs: Partial<RunsService['Service']>) =>
  fixRuns(runs as RunsService['Service'], (work) => Effect.runPromise(work));

describe('the watch’s runs', () => {
  test('a fix is a followed run that always plans and leaves the merge to be asked', async () => {
    const seen: unknown[] = [];
    const started = await port({
      startFollowed: (run, alone) =>
        Effect.sync(() => {
          seen.push([run.runId, run.name, run.settings, alone]);
        }),
    }).start(FIX, false);
    expect([started, seen]).toEqual([
      true,
      [['fix-1', 'Watch #123', { repo: 'acme/api', plans: 'always', merge: 'ask', rounds: 3 }, false]],
    ]);
  });

  test('Docket out of reach is not a start', async () => {
    const down = port({ startFollowed: () => Effect.fail(LinkDown.of('file: not linked right now')) });
    expect(await down.start(FIX, false)).toBe(false);
  });

  test('an answer to a run that no longer waits changes nothing', async () => {
    const moved = port({ decide: () => Effect.fail(NotWaiting.of('it is not waiting')) });
    expect(await moved.answer('fix-1', 'plan', true).then(() => 'taken')).toBe('taken');
  });
});
