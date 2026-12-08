// The agent's own queue (Valkey inside its container), as the features reach it.
import type { Queue } from 'bullmq';
import { Context } from 'effect';

export const AGENT = 'agent';

// The agent queue: chores of the agent itself (a stopped chat's resume, a review's worktrees released).
export class AgentQueue extends Context.Service<AgentQueue, Queue>()('agentlab/accounts/AgentQueue') {}

// The code index queue: its running job is what the Accounts page and the hub card show of the index.
export class IndexQueue extends Context.Service<IndexQueue, Queue | undefined>()('agentlab/accounts/IndexQueue') {}
