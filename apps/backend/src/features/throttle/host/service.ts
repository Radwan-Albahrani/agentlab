// The broker that admits agents' heavy jobs (installs, builds, tests) once their agent and the shared pool have room: a
// live admission service, not background work. A waiting shim hears back within half a second.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '../../../host/utils/context.ts';
import { failing, type CheckFailed } from '../../../host/utils/errors.ts';
import { Broker, liveFacts, serveBroker } from './utils/broker.ts';

export class ThrottleService extends Context.Service<
  ThrottleService,
  { readonly serve: (stop: AbortSignal) => Effect.Effect<void, CheckFailed> } // until `stop`
>()('agentlab/host/throttle/ThrottleService') {
  static readonly layer: Layer.Layer<ThrottleService, never, HostContext> = Layer.effect(
    ThrottleService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      const broker = new Broker(host.cluster, host.paths.throttle, liveFacts(host.run, host.paths.watch), host.log);
      return ThrottleService.of({
        serve: (stop) =>
          Effect.tryPromise({ try: () => serveBroker(broker, host.log, stop), catch: failing('throttle') }).pipe(
            wide('host.throttle.serve'),
          ),
      });
    }),
  );
}
