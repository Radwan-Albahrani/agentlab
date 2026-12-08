// The agent's own queue (Valkey inside its container), as the features reach it.
import type { Queue } from 'bullmq';
import { Context } from 'effect';

export const AGENT = 'agent';

// The agent queue: chores of the agent itself (a stopped chat's resume, a review's worktrees released).
export class AgentQueue extends Context.Service<AgentQueue, Queue>()('agentlab/accounts/AgentQueue') {}
