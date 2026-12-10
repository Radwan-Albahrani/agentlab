// What the inbox asks of the runs: the issues of a person's agents whose run can be resumed. The one place the inbox
// reaches the runs' rules, which are not on Effect yet.
import { Context, Effect, Layer } from 'effect';
import { Outside } from '@/entry/docket/outside.ts';
import { resumesOf } from '@/features/runs/index.ts';

export class InboxRunsService extends Context.Service<
  InboxRunsService,
  {
    // the issues of these agents whose run can be resumed, for their owner's Needs you
    readonly resumesOf: (agents: string[]) => Effect.Effect<ReturnType<typeof resumesOf>>;
  }
>()('agentlab/inbox/InboxRunsService', {
  make: Effect.gen(function* make() {
    const outside = yield* Outside;
    return { resumesOf: (agents) => outside.sync((ctx) => resumesOf(ctx, agents)) };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
