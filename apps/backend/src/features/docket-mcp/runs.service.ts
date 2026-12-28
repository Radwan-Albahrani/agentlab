// What the Docket MCP tools ask of the runs: an issue's current run and whether it is closed or running, what blocks it
// and why its start waits, what waits on its owner, and (on an agents' board) stopping, resuming and answering it.
import { Context, Effect, Layer } from 'effect';
import type { AgentWho, BoardRow } from '@/features/boards/index.ts';
import type { IssueRow, PendingStart } from '@/features/issues/index.ts';
import {
  isRunning,
  ownersHold,
  RunsApprovalService,
  RunsAskService,
  RunsBlockersService,
  RunsCurrentService,
  type RunRow,
} from '@/features/runs/index.ts';

type Ask = RunsAskService['Service'];

export class DocketMcpRunsService extends Context.Service<
  DocketMcpRunsService,
  {
    // done, canceled or a duplicate
    readonly closed: (issue: IssueRow) => Effect.Effect<boolean>;
    // the issue's current run, as a card shows it
    readonly current: (issue: IssueRow) => Effect.Effect<RunRow | undefined>;
    // whether an agent is working on the issue now
    readonly running: (issue: IssueRow) => Effect.Effect<boolean>;
    // the open issues that block it, by identifier
    readonly waitingOn: (issue: string) => Effect.Effect<string[]>;
    // a start waiting for its owner's OK, in words
    readonly startWhy: (about: NonNullable<PendingStart['about']>) => Effect.Effect<string>;
    // what only the agent's owner decides here, in words ('' : nothing)
    readonly held: (issue: IssueRow) => Effect.Effect<string>;
    readonly stop: (who: AgentWho, issue: IssueRow) => ReturnType<Ask['stop']>;
    readonly resume: (who: AgentWho, issue: IssueRow, board: BoardRow) => ReturnType<Ask['resume']>;
    readonly answer: (
      who: AgentWho,
      issue: IssueRow,
      board: BoardRow,
      yes: boolean,
      text: string,
    ) => ReturnType<Ask['decide']>;
  }
>()('agentlab/docket-mcp/DocketMcpRunsService', {
  make: Effect.gen(function* make() {
    const current = yield* RunsCurrentService;
    const blockers = yield* RunsBlockersService;
    const approval = yield* RunsApprovalService;
    const ask = yield* RunsAskService;
    return {
      held: (issue) => Effect.map(current.runOf(issue), (run) => ownersHold(issue, run)),
      stop: ask.stop,
      resume: ask.resume,
      answer: ask.decide,
      closed: (issue) => blockers.closed(issue),
      current: current.runOf,
      running: (issue) => Effect.map(current.runOf(issue), isRunning),
      waitingOn: blockers.waitingOn,
      startWhy: approval.startWhy,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        RunsCurrentService.layer,
        RunsBlockersService.layer,
        RunsApprovalService.layer,
        RunsAskService.layer,
      ),
    ),
  );
}
