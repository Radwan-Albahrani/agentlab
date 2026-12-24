// A run something in this agent starts and follows itself (a PR watch's fix): its issue is filed on the owner's own board,
// so they see what runs, and it goes the way of every card. Where Docket can't take it, it runs without a card.
import { Effect } from 'effect';
import type { PipelineSettings } from '@/features/runs/machine.ts';
import type { LinkDown } from '@/features/runs/errors.ts';
import { startRun } from './owner-events.ts';
import { BOARDLESS, type Brief } from './pipeline.ts';
import { Link, type Services } from './services.ts';

export interface Followed {
  runId: string;
  name: string; // what a run without a card is called
  title: string;
  body: string; // the issue, for people
  task: string; // the whole task, for its chat
  url: string; // where it came from, for a run without a card
  settings: PipelineSettings & { repo: string };
}

// `alone`: without a card when Docket can't be reached now (LinkDown otherwise, for the caller to try again).
export function startFollowed(f: Followed, alone: boolean): Effect.Effect<void, LinkDown, Services> {
  return Effect.gen(function* startFollowed() {
    const { runId, title, body } = f;
    const card: Brief = {
      identifier: f.name,
      url: f.url,
      title,
      body,
      board: { id: BOARDLESS, key: '', name: '' },
      labels: [],
      priority: 0,
    };
    const filed = (yield* Link).file({ runId, title, body });
    const issue = yield* alone ? filed.pipe(Effect.catchTag('LinkDown', () => Effect.succeed(undefined))) : filed;
    yield* startRun({
      runId,
      issue: issue ?? card,
      hints: { comments: [], links: [] },
      settings: f.settings,
      resume: false,
      earlier: [],
      followed: f.task,
    });
  });
}
