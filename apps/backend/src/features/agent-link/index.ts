// The agent-link feature: the WebSocket between the Docket service and each agent's Accounts app, both ends. The
// service dials each agent and serves it Docket's calls (its entry); the agent's end lets that one dial in and serves
// what the service may ask (the Accounts entry).
export { DocketLink, SERVED, type ToDocket } from './agent.client.ts';
export { AgentLinkController } from './controller.ts';
export { LinkEndpoint } from './endpoint.controller.ts';
export { AGENT_CALLS, type AgentClient, type LinkOptions } from './link.client.ts';
export { backoffMs, linkMachine, MAX_BACKOFF_MS, type LinkEvent } from './machine.ts';
export { AgentLinks, type LinksApi } from './service.ts';
export { retrying, unreached } from './utils/calls.ts';
export { keyMatches } from './utils/key.ts';
