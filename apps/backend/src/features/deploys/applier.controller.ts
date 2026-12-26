// The host API's routes of the Manage page: the tail of a job's log, and saving "Instructions for everyone".
import { host as calls } from '@agentlab/core/host';
import type { SavedInstructions } from '@agentlab/core/hub-parts';
import { tooLong } from '@agentlab/platform/files/instructions';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import { JOB_LOG_TAIL } from '@/core/utils/host-settings.ts';
import { hostRoute, type HostRoute } from '@/core/utils/host-routes.ts';
import { DeploysApplierService } from './applier.service.ts';

export class DeploysApplierController extends Context.Service<
  DeploysApplierController,
  { readonly routes: readonly HostRoute[] }
>()('agentlab/deploys/DeploysApplierController', {
  make: Effect.gen(function* make() {
    const deploys = yield* DeploysApplierService;
    return {
      routes: [
        hostRoute(calls.jobLog, (input) => Effect.map(deploys.log(input.id, JOB_LOG_TAIL), (text) => ({ text }))),
        hostRoute(calls.instructionsSet, (input): Effect.Effect<SavedInstructions, unknown> => {
          const why = tooLong(input.text);
          return why ? Effect.fail(refuse(400, why)) : deploys.saveInstructions(input.by, input.text, input.revision);
        }),
      ],
    };
  }),
}) {
  static readonly layer: Layer.Layer<DeploysApplierController, never, DeploysApplierService> = Layer.effect(
    this,
    this.make,
  );
}
