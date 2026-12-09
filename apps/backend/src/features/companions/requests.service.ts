// What the agents ask of their companions, from the request folders in their homes (one look a second): each request
// is taken out first (it may hold a secret), checked, queued as a job or answered at once.
import type { Request } from '@agentlab/platform/requests';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '../../entry/host/context.ts';
import { failing, type CheckFailed } from '../../utils/errors.ts';
import { intake } from './utils/requests.ts';

export type QueueRequest = (agent: string, request: Request, legacy?: string) => Promise<unknown>;

export class RequestsService extends Context.Service<
  RequestsService,
  { readonly intake: (queue: QueueRequest) => Effect.Effect<void, CheckFailed> }
>()('agentlab/companions/RequestsService') {
  static readonly layer: Layer.Layer<RequestsService, never, HostContext> = Layer.effect(
    RequestsService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return RequestsService.of({
        intake: (queue) => Effect.tryPromise({ try: () => intake(host, queue), catch: failing('agent requests') }),
      });
    }),
  );
}
