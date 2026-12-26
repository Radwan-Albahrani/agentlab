// The agent's instructions follow "Instructions for everyone": the file mounted from the cluster changes under a running
// agent, so its notes are written again (agent-config notes) when it does. New chats read them; running ones don't.
import { readInstructions } from '@agentlab/platform/files/instructions';
import { Context, Effect, Layer } from 'effect';
import { existsSync } from 'node:fs';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { shQuote } from '@/core/shell.ts';
import { every } from '@/core/utils/loop.ts';

const FOLLOW_MS = 30_000;

export class AgentSettingsJobs extends Context.Service<
  AgentSettingsJobs,
  { readonly follow: Effect.Effect<void>; readonly following: Effect.Effect<never> }
>()('agentlab/agent-settings/AgentSettingsJobs', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    let written: string | null = null; // the notes may predate a change made while this was down: written once more
    const follow = Effect.promise(async () => {
      if (written === null && !existsSync(ctx.env.sharedInstructions)) return; // no mount: the host agent
      const text = readInstructions(ctx.env.sharedInstructions);
      if (text === written) return;
      const r = await ctx.sh.run(`agent-config notes ${shQuote(ctx.env.agentId)}`);
      if (r.code) ctx.log.warn('the instructions for everyone are not in the notes yet:', r.out.slice(0, 200));
      else written = text;
    });
    return {
      follow,
      following: every(FOLLOW_MS, follow, (error) => {
        ctx.log.warn('reading the instructions for everyone failed:', error);
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
