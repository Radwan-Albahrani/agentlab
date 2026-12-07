// The agent's T3 as the Accounts app reaches it: @agentlab/t3's client on the app's paths and shell, made per call so
// a test that moves T3 (its endpoint, its shell) is followed.
import { join } from 'node:path';
import { client, type T3Client } from '@agentlab/t3';
import { Effect } from 'effect';
import type { Ctx } from './ctx.ts';

export function t3Userdata(ctx: Ctx): string {
  return join(ctx.paths.t3Home, 'userdata');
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
  });
}

// One T3 operation from promise code: its value, or its typed failure as the rejection.
export function t3<A, E>(work: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(work);
}
