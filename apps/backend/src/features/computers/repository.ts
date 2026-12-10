// The computers agents use through agentlab-local, one file per agent in <data>/computers (utils/store.ts).
import { join } from 'node:path';
import { Context, Layer } from 'effect';
import { fileStore, type ComputerStore } from './utils/store.ts';

export class ComputersRepository extends Context.Service<ComputersRepository, ComputerStore>()(
  'agentlab/computers/ComputersRepository',
) {
  static layer(data: string): Layer.Layer<ComputersRepository> {
    return Layer.succeed(ComputersRepository, ComputersRepository.of(fileStore(join(data, 'computers'))));
  }
}
