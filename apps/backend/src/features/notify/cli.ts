// The `notify` command of a T3 chat: a note to the agent's own owner, through the Accounts app.
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { NotifyFailed } from './errors.ts';
import { NotifyOwnerClient } from './owner.client.ts';
import { noteOf, type NotifyCalls, type WAIT } from './utils/command.ts';

export class NotifyCli extends Context.Service<
  NotifyCli,
  {
    // the command's run: 0 or 1, what went wrong on stderr (`thread`: the chat it runs in; `api`: the owner client's calls)
    readonly run: (
      args: string[],
      thread: string,
      out: (t: string) => void,
      err: (t: string) => void,
      api?: NotifyCalls,
      wait?: typeof WAIT,
    ) => Effect.Effect<number>;
  }
>()('agentlab/notify/NotifyCli', {
  make: Effect.gen(function* make() {
    const owner = yield* NotifyOwnerClient;
    return {
      run: (args, thread, out, err, api, wait) =>
        Effect.gen(function* command() {
          const calls = api ?? (yield* owner.calls());
          return yield* Effect.tryPromise({
            try: () => noteOf(calls, args, thread, wait),
            catch: (error) => new NotifyFailed({ message: errorText(error) }),
          });
        }).pipe(
          Effect.match({
            onSuccess: (text) => {
              out(`${text}\n`);
              return 0;
            },
            onFailure: (error) => {
              err(`notify: ${error.message}\n`);
              return 1;
            },
          }),
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(NotifyOwnerClient.layer));
}
