// What every part of the Accounts app works with: the agent's identity and files, the commands it runs and the
// sign-in sessions. The accounts entry builds the real one; tests build theirs with fakes.
import { Context } from 'effect';
import type { Logger } from '@agentlab/platform/log';
import type { Logins } from '../../features/sign-ins/index.ts';
import type { AgentEnv, Paths } from './env.ts';
import type { Shell } from '../../utils/shell.ts';

export interface Ctx {
  env: AgentEnv;
  paths: Paths;
  sh: Shell;
  logins: Logins;
  log: Logger;
  now(): number; // epoch seconds
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

// The Ctx as the features' Effect services ask for it.
export class AgentCtx extends Context.Service<AgentCtx, Ctx>()('agentlab/accounts/AgentCtx') {}
