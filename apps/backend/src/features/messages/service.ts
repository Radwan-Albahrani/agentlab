// The `message` command of a T3 chat: it messages a person for the owner (utils/command.ts).
import { Context, Effect, Layer } from 'effect';
import { MessagesFilesClient } from './files.client.ts';
import { message, type MessageDeps } from './utils/command.ts';

export class MessagesService extends Context.Service<
  MessagesService,
  // the command's exit code
  { readonly run: (args: readonly string[], deps: MessageDeps) => Effect.Effect<number> }
>()('agentlab/messages/MessagesService', {
  make: Effect.gen(function* make() {
    const files = yield* MessagesFilesClient;
    return { run: (args, deps) => Effect.promise(() => message(args, { ...deps, files })) };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(MessagesFilesClient.layer));
}
