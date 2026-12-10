// What the Docket MCP tools ask of the runs: an issue's current run and whether it is closed or running, what blocks it
// and why its start waits. The one place the tools reach the runs' rules, which are not on Effect yet.
import { Context, Effect, Layer } from 'effect';
import { Outside } from '@/entry/docket/outside.ts';
import type { IssueRow, PendingStart } from '@/features/issues/index.ts';
import { closed, isRunning, runOf, startWhy, waitingOn, type RunRow } from '@/features/runs/index.ts';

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
  }
>()('agentlab/docket-mcp/DocketMcpRunsService', {
  make: Effect.gen(function* make() {
    const outside = yield* Outside;
    return {
      closed: (issue) => outside.sync((ctx) => closed(ctx, issue)),
      current: (issue) => outside.sync((ctx) => runOf(ctx, issue)),
      running: (issue) => outside.sync((ctx) => isRunning(runOf(ctx, issue))),
      waitingOn: (issue) => outside.sync((ctx) => waitingOn(ctx, issue)),
      startWhy: (about) => outside.sync((ctx) => startWhy(ctx, about)),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
