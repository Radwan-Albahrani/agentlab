// A fix of the watch goes the way a Docket card does (the runs feature): an issue on the owner's own board, a chat of its
// own that plans it, does it in a worktree and opens a draft PR, a review by the companion or the agent itself, and
// findings and failing CI back to that chat until nothing is left. The watch follows it and answers what it asks.
import { Effect } from 'effect';
import type { RunLook, RunsService } from '@/features/runs/index.ts';
import { ROUNDS } from './spec.ts';

export type { RunLook };

export interface FixStart {
  id: string;
  number: number; // the watched PR
  repo: string;
  title: string;
  body: string; // the issue, for people
  task: string;
  url: string; // the watch on the hub
}

export interface ReviewAsk {
  pr: { repo: string; number: number; url: string };
  about: { identifier: string; title: string };
  box: string; // its folder: the verdict lands there as review.json
}

export interface FixRuns {
  start: (fix: FixStart) => Promise<void>; // its card is filed as soon as Docket answers
  look: (id: string) => Promise<RunLook | undefined>;
  // the watch's answer to what the run waits on; one it no longer waits on changes nothing
  answer: (id: string, ask: 'plan' | 'question' | 'stalled', yes: boolean, text?: string) => Promise<void>;
  // what the run waits on is the owner's to answer: asked on its card, in these words
  passOn: (id: string, text: string) => Promise<void>;
  // `closes`: nothing is left to fix, and why: its card says so and is canceled
  stop: (id: string, by: string, closes?: string) => Promise<void>;
  // the watch is done with the run: its asks reach its card (`text`: in these words) until the watch takes it back
  letGo: (id: string, text: string) => Promise<void>;
  follow: (id: string) => Promise<void>;
  // the brief of the agent's own review of a PR no run made
  reviewOf: (review: ReviewAsk) => Promise<string>;
}

type Runs = RunsService['Service'];
type Promised = <A, E>(work: Effect.Effect<A, E>) => Promise<A>;

export function fixRuns(runs: Runs, run: Promised): FixRuns {
  return {
    start: ({ id, number, repo, title, body, task, url }) =>
      run(
        runs.startFollowed({
          runId: id,
          name: `Watch #${number}`,
          title,
          body,
          task,
          url,
          settings: { repo, plans: 'always', merge: 'ask', rounds: ROUNDS },
        }),
      ),
    look: (id) => run(runs.look(id)),
    answer: (id, ask, yes, text) =>
      run(
        runs
          .decide({ runId: id, ask, yes, by: 'the watch', ...(text && { text: text.slice(0, 2000) }) })
          .pipe(Effect.catchTag('NotWaiting', () => Effect.void)),
      ),
    passOn: (id, text) => run(runs.passOn(id, text)),
    stop: (id, by, closes) => run(runs.stop(id, by, closes)),
    letGo: (id, text) => run(runs.letGo(id, text)),
    follow: (id) => run(runs.follow(id)),
    reviewOf: ({ pr, about, box }) => run(runs.reviewOf(pr, about, box)),
  };
}
