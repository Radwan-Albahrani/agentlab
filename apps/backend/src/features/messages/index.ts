// The messages feature: the `message` command, a T3 chat's way to message a person for the owner through a companion's
// outbox (the companion's side is features/outbox, utils/chat-messages.ts).
import { Layer } from 'effect';
import { MessagesService } from './service.ts';

export const MessagesLayer = Layer.mergeAll(MessagesService.layer);

export { MessagesService } from './service.ts';
export { MessagesFilesClient } from './files.client.ts';
export { USAGE as MESSAGE_USAGE, type MessageDeps, type MessageFiles } from './utils/command.ts';
