// Rewrites the agent's CLAUDE.md and AGENTS.md notes (agent-config notes); a failure is only logged by the caller.
import { Context, Effect, Layer } from 'effect';

export class ModelsNotesService extends Context.Service<
  ModelsNotesService,
  { readonly refresh: Effect.Effect<void> }
>()('agentlab/models/ModelsNotesService', {
  make: Effect.succeed({ refresh: Effect.void }),
}) {
  // refreshing the notes is `refresh`, run by the app that owns the agent's files
  static layer(refresh: () => Promise<void>): Layer.Layer<ModelsNotesService> {
    return Layer.succeed(ModelsNotesService, { refresh: Effect.promise(refresh) });
  }
}
