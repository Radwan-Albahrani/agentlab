// What the service serves an agent over its link. The agent is whoever the service dialled: nothing in a payload can
// make it speak for another agent.
import { CallError } from '@agentlab/core';
import type { toDocket } from '@agentlab/core/docket-link';
import type { Handlers } from '@agentlab/platform/rpc/link';
import { DocketError, type Ctx } from '@/entry/docket/ctx.ts';
import { ownerOf } from '@/entry/docket/legacy/boards.ts';
import type { DocketMcpApi } from '@/features/docket-mcp/index.ts';
import { split } from '@/entry/docket/legacy/issues.ts';
import { mentionReport } from '@/entry/docket/legacy/mentions.ts';
import { report } from '@/features/runs/index.ts';

export class AgentLinkController {
  private readonly ctx: Ctx;
  private readonly mcp: DocketMcpApi;

  constructor(ctx: Ctx, mcp: DocketMcpApi) {
    this.ctx = ctx;
    this.mcp = mcp;
  }

  // a Docket refusal as the status the agent's call fails with
  private async refusing<T>(fn: () => Promise<T> | T): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof DocketError) throw new CallError(error.status, error.message, '');
      throw error;
    }
  }

  handlers(agent: string): Handlers<typeof toDocket> {
    const { ctx, mcp } = this;
    const owner = (): string => {
      const found = ownerOf(ctx, agent);
      if (!found) throw new CallError(403, `${agent} is not an agent of this cluster`, '');
      return found;
    };
    return {
      mcp: (input) =>
        this.refusing(async () => {
          const who = {
            kind: 'agent' as const,
            agent,
            owner: owner(),
            ...(input.companion ? { companion: input.companion } : {}),
          };
          return { message: await mcp.handle(who, input.thread, input.message) };
        }),
      companions: (input) =>
        this.refusing(() => {
          owner();
          ctx.companions.setCompanions(agent, input.own, input.companions, input.repos);
          return { ok: true as const };
        }),
      report: (input) =>
        this.refusing(async () => {
          owner();
          await report(ctx, agent, input);
          return { ok: true as const };
        }),
      split: (input) =>
        this.refusing(async () => {
          owner();
          return split(ctx, agent, input);
        }),
      mention: (input) =>
        this.refusing(async () => {
          owner();
          await mentionReport(ctx, agent, input);
          return { ok: true as const };
        }),
    };
  }
}
