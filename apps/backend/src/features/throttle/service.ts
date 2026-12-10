// The broker that admits agents' heavy jobs (installs, builds, tests) once their agent and the shared pool have room: a
// live admission service, not background work. A waiting shim hears back within half a second. The agent's end of the
// same handshake is run.service.ts.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/entry/host/context.ts';
import { failing, type CheckFailed } from '@/utils/errors.ts';
import { ThrottleRepository } from './repository.ts';
import { Broker, liveFacts, serveBroker } from './utils/broker.ts';

export class ThrottleService extends Context.Service<
  ThrottleService,
  { readonly serve: (stop: AbortSignal) => Effect.Effect<void, CheckFailed> } // until `stop`
>()('agentlab/throttle/ThrottleService') {
  static readonly layer: Layer.Layer<ThrottleService, never, HostContext> = Layer.effect(
    ThrottleService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      const { peaks } = yield* ThrottleRepository;
      const broker = new Broker(host.cluster, peaks, liveFacts(host.run, host.paths.watch), host.log);
      return ThrottleService.of({
        serve: (stop) =>
          Effect.tryPromise({ try: () => serveBroker(broker, host.log, stop), catch: failing('throttle') }).pipe(
            wide('host.throttle.serve'),
          ),
      });
    }),
  ).pipe(Layer.provide(ThrottleRepository.layer));
}
