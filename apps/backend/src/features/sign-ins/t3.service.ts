// The owner's T3 Connect link and the job that finishes it: T3 picks a link up when it starts, so the job follows the
// sign-in to its end and then restarts T3 once no chat is running.
import { add, delayUntil, handle, type Handler } from '@agentlab/platform/queue';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import type { T3Link, T3LinkAct } from '@agentlab/core/accounts';
import type { z } from 'zod';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { AgentQueue } from '@/core/queue.ts';
import { Runner } from '@/core/runner.ts';
import { t3Link } from './utils/defs.ts';
import { connect, disconnect, t3LinkOf, T3_FLOW } from './utils/t3.ts';

const SIGNING_IN_MS = 5 * SECOND_MS;
const BUSY_MS = 30 * SECOND_MS;
const JOB_ID = 't3-link';

export class SignInsT3Service extends Context.Service<
  SignInsT3Service,
  {
    readonly state: Effect.Effect<T3Link>;
    // '' when done, else why not
    readonly act: (ask: z.infer<typeof T3LinkAct>) => Effect.Effect<string>;
    readonly handlers: readonly Handler[];
  }
>()('agentlab/sign-ins/SignInsT3Service', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const queue = yield* AgentQueue;
    const run = (yield* Runner).promise;
    const follow = async (): Promise<void> => {
      await add(queue, t3Link, {}, { jobId: JOB_ID }); // one waits or runs at a time
    };
    let failed = ''; // why the last restart onto the link did not happen; Connect tries again
    const busy = () =>
      run(
        Effect.suspend(() => ctx.t3.client().busy).pipe(Effect.orElseSucceed(() => true)), // unknown is busy
      );
    // one look: again later while the person signs in or a chat runs, else T3 restarts onto the new link
    const finish = async (): Promise<void> => {
      const { state } = await t3LinkOf(ctx);
      if (state === 'waiting') await delayUntil(Date.now() + SIGNING_IN_MS, 'the sign-in');
      if (state !== 'restarting') return;
      if (await busy()) {
        await delayUntil(Date.now() + BUSY_MS, 'running chats');
        return;
      }
      await ctx.logins.stop(T3_FLOW);
      failed = await run(
        Effect.suspend(() => ctx.t3.client().restartServer).pipe(
          Effect.as(''),
          Effect.catch((e) => Effect.succeed(e.why)),
        ),
      );
    };
    return {
      state: Effect.promise(async (): Promise<T3Link> => {
        const link = await t3LinkOf(ctx);
        if (link.state !== 'restarting') return link;
        if (failed) return { ...link, state: 'failed', screen: failed };
        await follow(); // the job is queued again if it was lost
        return link;
      }),
      act: ({ action, how }) =>
        Effect.promise(async () => {
          if (action === 'disconnect') return disconnect(ctx);
          if (action === 'cancel') {
            await ctx.logins.stop(T3_FLOW);
            return '';
          }
          failed = '';
          const why = await connect(ctx, how);
          if (!why) await follow();
          return why;
        }),
      handlers: [handle(t3Link, finish)],
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
