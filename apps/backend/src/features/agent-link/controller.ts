// What the service serves an agent over its link. The agent is whoever the service dialled: nothing in a payload can
// make it speak for another agent.
import { CallError } from '@agentlab/core';
import type { toDocket } from '@agentlab/core/docket-link';
import type { Handlers } from '@agentlab/platform/rpc/link';
import { Context, Effect, Layer } from 'effect';
import { DocketCtx, DocketError } from '@/entry/docket/ctx.ts';
import { ownerOf } from '@/entry/docket/legacy/boards.ts';
import { split } from '@/entry/docket/legacy/issues.ts';
import { mentionReport } from '@/entry/docket/legacy/mentions.ts';
import { DocketMcpService } from '@/features/docket-mcp/index.ts';
import { report } from '@/features/runs/index.ts';

export class AgentLinkController extends Context.Service<
  AgentLinkController,
  { readonly handlers: (agent: string) => Handlers<typeof toDocket> }
>()('agentlab/agent-link/AgentLinkController', {
  make: Effect.gen(function* make() {
    const ctx = yield* DocketCtx;
    const mcp = yield* DocketMcpService;
    // a Docket refusal as the status the agent's call fails with, any other failure as it came
    const refusing = <A>(work: Effect.Effect<A, unknown>): Promise<A> =>
      Effect.runPromise(
        Effect.mapError(work, (error) =>
          error instanceof DocketError ? new CallError(error.status, error.message, '') : error,
        ),
      );
    // what the not yet converted parts do, as an Effect that fails with what they threw
    const attempt = <A>(run: () => Promise<A> | A) =>
      Effect.tryPromise({ try: () => Promise.resolve(run()), catch: (error) => error });
    return {
      handlers: (agent) => {
        const owner = Effect.flatMap(
          attempt(() => ownerOf(ctx, agent)),
          (found) =>
            found
              ? Effect.succeed(found)
              : Effect.fail(new CallError(403, `${agent} is not an agent of this cluster`, '')),
        );
        return {
          mcp: (input) =>
            refusing(
              Effect.gen(function* mcpCall() {
                const who = {
                  kind: 'agent' as const,
                  agent,
                  owner: yield* owner,
                  ...(input.companion ? { companion: input.companion } : {}),
                };
                return { message: yield* attempt(() => mcp.handle(who, input.thread, input.message)) };
              }),
            ),
          companions: (input) =>
            refusing(
              Effect.gen(function* companionsCall() {
                yield* owner;
                yield* attempt(() => {
                  ctx.companions.setCompanions(agent, input.own, input.companions, input.repos);
                });
                return { ok: true as const };
              }),
            ),
          report: (input) =>
            refusing(
              Effect.gen(function* reportCall() {
                yield* owner;
                yield* attempt(() => report(ctx, agent, input));
                return { ok: true as const };
              }),
            ),
          split: (input) =>
            refusing(
              Effect.gen(function* splitCall() {
                yield* owner;
                return yield* attempt(() => split(ctx, agent, input));
              }),
            ),
          mention: (input) =>
            refusing(
              Effect.gen(function* mentionCall() {
                yield* owner;
                yield* attempt(() => mentionReport(ctx, agent, input));
                return { ok: true as const };
              }),
            ),
        };
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
