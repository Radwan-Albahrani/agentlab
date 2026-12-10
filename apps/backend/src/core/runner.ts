// How code that takes a Promise (a queue job's handler, a route's, a host's callback) runs an Effect: the entry makes the
// one runner, over the services it provided, so no feature runs an Effect itself.
import { Context, Layer, type Effect } from 'effect';

export interface RunOptions {
  readonly signal?: AbortSignal;
}

export interface RunApi {
  readonly promise: <A, E>(effect: Effect.Effect<A, E>, options?: RunOptions) => Promise<A>;
}

export class Runner extends Context.Service<Runner, RunApi>()('agentlab/Runner') {
  static make(run: RunApi['promise']): RunApi {
    return { promise: run };
  }

  static layer(run: RunApi['promise']): Layer.Layer<Runner> {
    return Layer.succeed(Runner, Runner.make(run));
  }
}
