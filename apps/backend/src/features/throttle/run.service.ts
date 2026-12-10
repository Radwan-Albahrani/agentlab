// The agent's end of the throttle: runs one heavy command (a build, a test run, an install) the throttle shim sent
// here, once the host's broker says go, and reports its peak memory. Without a live broker it waits until this agent's
// own memory has room. Its output is the command's own, so it writes no log event of its own.
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/utils/errors.ts';
import { defaults, main, type Options } from './utils/throttle-run.ts';

export type Outcome = number | NodeJS.Signals; // how the command ended: its exit code, or the signal

export class ThrottleRunService extends Context.Service<
  ThrottleRunService,
  { readonly run: (argv: readonly string[]) => Effect.Effect<Outcome, CheckFailed> } // <tool> <real tool> <args...>
>()('agentlab/throttle/ThrottleRunService') {
  static layer(options: Options = defaults()): Layer.Layer<ThrottleRunService> {
    return Layer.succeed(
      ThrottleRunService,
      ThrottleRunService.of({
        run: (argv) => Effect.tryPromise({ try: () => main(argv, options), catch: failing('throttle run') }),
      }),
    );
  }
}
