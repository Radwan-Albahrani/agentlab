// The agents feature: the cluster's agents as the hub reads them (where each one's Accounts app is, links, the
// viewer's agents), each agent's card made by its Accounts app and kept by the hub, and the hub's agent pages.
import { Effect, Layer } from 'effect';
import { AgentsController } from './controller.ts';
import { AgentsHubController } from './hub.controller.ts';
import { AgentsService } from './service.ts';

// The Accounts side: the agent's card (it needs the agent's context and the card's parts).
export const AgentsLayer = Layer.mergeAll(AgentsService.layer, AgentsController.layer);

// The hub's routes for it: where the hub's api lists them.
export const AGENTS_ROUTES = Effect.runSync(Effect.map(AgentsHubController.make, ({ routes }) => routes));

export { AgentsController } from './controller.ts';
export { AgentsClient, ASKS_TIMEOUT, SUMMARY_FRESH, SUMMARY_KEEP, type AgentsApi, type Summary } from './client.ts';
export { AgentsCardService, type Card } from './card.service.ts';
export { AgentsHubController } from './hub.controller.ts';
export { AgentsService } from './service.ts';
export {
  ACCOUNTS,
  ACCOUNTS_PORT,
  accountsKey,
  accountsUrl,
  agentDir,
  anyPublished,
  app,
  APPS,
  apps,
  chatApps,
  fixedOwner,
  link,
  links,
  poolMb,
  requestHost,
  sizeMb,
  type Links,
} from './utils/cluster.ts';
export { accountsPage, agent, agentCard, agents, poolMemory, withState } from './utils/screens.ts';
export { summary, type CardParts } from './utils/summary.ts';
export {
  agentStates,
  askingChats,
  chatLink,
  CONVERT_FIELDS,
  converts,
  docketNeeds,
  failedJobs,
  myDisk,
  ownT3Ready,
  ownWatchAsks,
  ownWatches,
  shownCompanions,
  type View,
} from './utils/view.ts';
