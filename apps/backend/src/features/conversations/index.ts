// The conversations feature: what the owner sees of every conversation the companion has, in one service. So far:
// what a conversation can be asked to do (capabilities) and how an ask ends (outcome). The head every thread opens
// with, where it opens and how it is shown come next.
import { ConversationsService } from './service.ts';

// What the conversations need from the process: nothing, they read only the facts they are given.
export const ConversationsLayer = ConversationsService.layer;

export { ConversationsService } from './service.ts';
export { capabilities, why, type Subject } from './utils/capabilities.ts';
export { AskRefused, done, refused, settle, type Outcome } from './utils/outcome.ts';
