// The agent's side of the cleanup: stops orphans (processes re-parented to init, not supervisord's) that used no CPU
// for JANITOR_IDLE_MINUTES. A look is the agent-worker's `janitor` job; what it saw stays in the service between looks.
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/utils/errors.ts';
import { idleSeconds, Janitor, orphans, supervised } from './utils/orphans.ts';

export class OrphansService extends Context.Service<
  OrphansService,
  { readonly look: Effect.Effect<number[], CheckFailed> } // the pids it stopped
>()('agentlab/cleanup/OrphansService') {
  static readonly layer: Layer.Layer<OrphansService> = Layer.sync(OrphansService, () => {
    const janitor = new Janitor(idleSeconds());
    return OrphansService.of({
      look: Effect.tryPromise({
        try: async () => janitor.look(orphans(), await supervised()),
        catch: failing('orphans'),
      }),
    });
  });
}
