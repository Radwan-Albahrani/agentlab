// The notify feature: an agent's own notes to its owner. The command (`notify`), the Accounts app's store of them until
// the hub takes them, and the routes of both.
import { Layer } from 'effect';
import { NotifyController } from './controller.ts';

export const NotifyLayer = Layer.mergeAll(NotifyController.layer);

export { NotifyCli } from './cli.ts';
export { NotifyController } from './controller.ts';
export { NotifyService, type NewNote } from './service.ts';
export { accountsAddress } from './utils/address.ts';
export { agentNotes } from './schema.ts';
export { USAGE as NOTIFY_USAGE, said } from './utils/command.ts';
