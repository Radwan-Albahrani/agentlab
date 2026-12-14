// What the companion's other parts ask of a conversation: what it can be asked to do. The head every thread opens with,
// where it opens and how it is shown are added here as they move in; the functions are in utils/.
import { Context, Effect, Layer } from 'effect';
import { capabilities, type Subject } from './utils/capabilities.ts';

export class ConversationsService extends Context.Service<
  ConversationsService,
  {
    // what a conversation with these facts can be asked to do (the hub offers an action only when this says yes)
    readonly capabilities: typeof capabilities;
  }
>()('agentlab/conversations/ConversationsService', {
  make: Effect.sync(() => ({ capabilities })),
}) {
  static readonly layer = Layer.effect(ConversationsService, ConversationsService.make);
}

export type { Subject };
