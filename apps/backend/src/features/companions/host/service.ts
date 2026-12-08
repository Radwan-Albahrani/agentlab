// What the agents ask of their companions, from the request folders in their homes (one look a second): each request
// is taken out first (it may hold a secret), checked, queued as a job or answered at once.
import type { Request } from '@agentlab/platform/requests';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '../../../host/utils/context.ts';
import { failing, type CheckFailed } from '../../../host/utils/errors.ts';
import { intake } from './utils/requests.ts';

export type QueueRequest = (agent: string, request: Request, legacy?: string) => Promise<unknown>;

export class CompanionsService extends Context.Service<
  CompanionsService,
  { readonly intake: (queue: QueueRequest) => Effect.Effect<void, CheckFailed> }
>()('agentlab/host/companions/CompanionsService') {
  static readonly layer: Layer.Layer<CompanionsService, never, HostContext> = Layer.effect(
    CompanionsService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      return CompanionsService.of({
        intake: (queue) => Effect.tryPromise({ try: () => intake(host, queue), catch: failing('agent requests') }),
      });
    }),
  );
}
