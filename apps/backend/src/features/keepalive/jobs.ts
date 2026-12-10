// The usage window ping's job, on the agent's queue: one per provider instance under its id, which runs its ping and
// delays itself to the next one (its data keeps the last ping and the failures in a row, which the hub shows).
// `usagePing` is its definition (the Accounts app registers it); `KeepaliveJobs` is what it does when it runs.
import { Context, Effect, Layer } from 'effect';
import { step, type Deps } from './utils/keepalive.ts';
import type { PingData } from './utils/ping-job.ts';

export { PingData, usagePing } from './utils/ping-job.ts';

export class KeepaliveJobs extends Context.Service<
  KeepaliveJobs,
  {
    // One ping and what follows: the job's data after it and when it runs next (epoch ms; null: the job ends)
    readonly ping: (data: PingData) => Effect.Effect<{ data: PingData; next: number | null }>;
  }
>()('agentlab/keepalive/KeepaliveJobs') {
  static make(deps: Deps): Context.Service.Shape<typeof KeepaliveJobs> {
    return { ping: (data) => Effect.promise(() => step(deps, data)) };
  }

  static layer(deps: Deps): Layer.Layer<KeepaliveJobs> {
    return Layer.succeed(this, this.make(deps));
  }
}
