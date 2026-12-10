// The hub's side: the stacks agentctl rendered, read-only (a stack's compose file is changed in cluster.toml, then
// deployed). The host's side, the containers it sees and the network fixes, is applier.service.ts.
import { Context, Effect, Layer } from 'effect';
import { Refusal } from '@/utils/answer.ts';
import { StacksRepository } from './repository.ts';
import type { Stack } from './utils/rendered.ts';

export interface StacksApi {
  list(): Stack[];
  // the stack's compose file; a Refusal for a stack there is none of
  read(sid: string): string;
}

export class StacksService extends Context.Service<StacksService, StacksApi>()('agentlab/stacks/StacksService') {
  static readonly layer: Layer.Layer<StacksService, never, StacksRepository> = Layer.effect(
    StacksService,
    Effect.gen(function* make() {
      const repo = yield* StacksRepository;
      return StacksService.of({
        list: repo.list,
        read: (sid) => {
          if (!repo.list().some((s) => s.id === sid)) throw new Refusal('Unknown stack.');
          return repo.compose(sid);
        },
      });
    }),
  );
}
