// What every part of the Accounts app works with: the agent's identity and files, the commands it runs and the
// sign-in sessions. main.ts builds the real one; tests build theirs with fakes.
import { Context } from 'effect';
import { logger, type Logger } from '@agentlab/platform/log';
import { agentEnv, pathsOf, type AgentEnv, type Paths } from './env.ts';
import { Logins, tmuxSessions } from '../../accounts/utils/logins.ts';
import { realShell, type Shell } from '../../utils/shell.ts';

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

export function realCtx(): Ctx {
  const env = agentEnv();
  return {
    env,
    paths: pathsOf(env.home, env.codexHome),
    sh: realShell,
    logins: new Logins(tmuxSessions(realShell)),
    log: logger('accounts'),
    now: () => Date.now() / 1000,
    fetch,
  };
}
