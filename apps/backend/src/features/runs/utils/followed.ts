// A run something in this agent starts and follows itself (a PR watch's fix): it goes the way of every card, and its
// issue on the owner's own board is filed by a step of the run (the `file` effect), tried again until Docket answers.
import { Effect } from 'effect';
import { begin, save, type PipelineSettings } from '@/features/runs/machine.ts';
import { RunsRepository } from '@/features/runs/repository.ts';
import { drain } from './effects.ts';
import { load, noteUnlocked } from './moves.ts';
import { BOARDLESS, freshFacts, ownBranch, type Dispatch } from './pipeline.ts';
import { Jobs, locked, nowMs, type Services } from './services.ts';

export interface Followed {
  runId: string;
  name: string; // what the run is called until its card is filed
  title: string;
  body: string; // the issue, for people
  task: string; // the whole task, for its chat
  url: string; // where it came from, until its card is filed
  settings: PipelineSettings & { repo: string };
}

// Written first, then one try at its card before its chat starts; the same call again starts nothing twice.
export function startFollowed(f: Followed): Effect.Effect<void, never, Services> {
  return Effect.gen(function* startFollowed() {
    const { runId } = f;
    yield* locked(runId, write(f));
    const due = yield* drain(runId, 'file');
    if (due !== undefined) yield* (yield* Jobs).drain(runId, 'file', Math.max(0, due - (yield* nowMs)));
    yield* locked(runId, noteUnlocked(runId, { detail: 'attempt 1' })); // told, and ticked
  });
}

function write(f: Followed): Effect.Effect<void, never, RunsRepository> {
  return Effect.gen(function* write() {
    const { runId } = f;
    if (yield* load(runId)) return;
    const now = yield* nowMs;
    const dispatch: Dispatch = {
      runId,
      issue: {
        identifier: f.name,
        url: f.url,
        title: f.title,
        body: f.body,
        board: { id: BOARDLESS, key: '', name: '' },
        labels: [],
        priority: 0,
      },
      hints: { comments: [], links: [] },
      settings: f.settings,
      resume: false,
      earlier: [],
      followed: f.task,
    };
    const file = { runId, key: `${runId}-file`, lane: 'file', effect: { effect: 'file' }, state: 'pending' } as const;
    yield* (yield* RunsRepository).insert(
      {
        runId,
        dispatch,
        saved: save(begin(f.settings)),
        facts: { ...freshFacts(), branch: ownBranch(dispatch) },
        updatedMs: now,
      },
      [{ ...file, atMs: now }],
    );
  });
}
