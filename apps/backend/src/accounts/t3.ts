// The agent's T3 as the Accounts app reaches it: @agentlab/t3's client on the app's paths and shell, made per call so
// a test that moves T3 (its endpoint, its shell) is followed.
import { join } from 'node:path';
import { client, inAgent, type Cli, type T3Client } from '@agentlab/t3';
import { readSettings } from '../features/models/index.ts';
import { Effect } from 'effect';
import type { Ctx } from '../entry/accounts/ctx.ts';
import type { ModelSettings } from '@agentlab/core/models';

export function t3Userdata(ctx: Ctx): string {
  return join(ctx.paths.t3Home, 'userdata');
}

// T3's CLI in the agent, for @agentlab/t3/auth's pairing.
export function t3Cli(ctx: Ctx): Cli {
  return inAgent({
    home: ctx.paths.t3Home,
    workspace: ctx.env.workspace,
    exec: (argv, opts) => ctx.sh.exec(argv, opts),
  });
}

export function t3Of(ctx: Ctx): T3Client {
  return client({
    home: ctx.paths.t3Home,
    userdata: t3Userdata(ctx),
    db: ctx.paths.t3Db,
    workspace: ctx.env.workspace,
    mcp: ctx.env.t3Mcp,
    exec: (argv, opts) => ctx.sh.exec(argv, opts),
    state: ctx.paths.state,
    modelSettings: () => modelSettingsOf(ctx),
    url: ctx.env.t3Url,
    supervisor: ctx.env.supervisorConf,
  });
}

// One T3 operation from promise code: its value, or its typed failure as the rejection.
export function t3<A, E>(work: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(work);
}

// The owner's model settings for this agent (Token efficiency mode is its `token_efficiency` setting).
export function modelSettingsOf(ctx: Ctx): ModelSettings {
  return readSettings({ models: ctx.paths.modelSettings, agent: ctx.paths.settings });
}
