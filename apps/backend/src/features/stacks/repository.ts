// The hub's read of the compose files agentctl rendered: the stacks there are, and one's text.
import { Context, Layer } from 'effect';
import { listed, readCompose, type Stack } from './utils/rendered.ts';

export class StacksRepository extends Context.Service<
  StacksRepository,
  {
    readonly list: () => Stack[];
    readonly compose: (sid: string) => string;
  }
>()('agentlab/stacks/StacksRepository') {
  static layer(rendered: string): Layer.Layer<StacksRepository> {
    return Layer.succeed(
      StacksRepository,
      StacksRepository.of({ list: () => listed(rendered), compose: (sid) => readCompose(rendered, sid) }),
    );
  }
}
