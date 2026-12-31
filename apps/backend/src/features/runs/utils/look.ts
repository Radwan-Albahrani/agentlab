// A run as whoever started and follows it reads it: where it stands, what it waits on them for, and its pull request.
import type { Ask, Hold, Stage } from '@agentlab/core/docket-model';
import { askOf, stageOf } from '@/features/runs/machine.ts';
import { boardless, type Facts, type Loaded } from './pipeline.ts';

export interface RunLook {
  stage: Stage;
  ask: { id: string; kind: Ask; text: string } | null; // id: the same while it waits on the same answer
  hold: Hold | ''; // why its chat is stuck (ask: stalled)
  pr: Facts['pr'];
  review: { head: string; url: string; summary: string }; // head: the commit its last review saw
  ci: Facts['ci'];
  waiting: boolean; // approved, but its failing checks wait for a person: not to be merged yet
  card: string; // its issue on the hub ('' : it has none)
  chats: string[]; // its chats in T3, the one that does the work first
  ended: string; // why it stopped or failed
}

export function lookAt(run: Loaded): RunLook {
  const { facts, snapshot, chats } = run;
  const { attempt, hold } = snapshot.context;
  const kind = askOf(snapshot);
  const { head, url, summary } = facts.review;
  return {
    stage: stageOf(snapshot),
    ask: kind && { id: `${attempt}-${facts.owed}-${kind}`, kind, text: facts.asked },
    hold,
    pr: facts.pr,
    review: { head, url, summary },
    ci: facts.ci,
    waiting: snapshot.context.waiting,
    card: boardless(run.dispatch) ? '' : run.dispatch.issue.url,
    chats: [chats.work, chats.review].filter(Boolean),
    ended: facts.ended,
  };
}
