// What the service serves an agent over its link. The agent is whoever the service dialled: nothing in a payload can
// make it speak for another agent.
import { CallError } from '@agentlab/contracts';
import type { toDocket } from '@agentlab/contracts/docket-link';
import type { Handlers } from '@agentlab/contracts/link';
import { ownerOf } from '../access.ts';
import { setCompanions } from '../companions.ts';
import { DocketError, type Ctx } from '../ctx.ts';
import type { Mcp } from '../mcp/server.ts';
import { mentionReport } from '../mentions.ts';
import { report } from '../runs.ts';
import { split } from '../split.ts';

async function refusing<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof DocketError) throw new CallError(error.status, error.message, '');
    throw error;
  }
}

export function handlersFor(ctx: Ctx, mcp: Mcp, agent: string): Handlers<typeof toDocket> {
  const owner = (): string => {
    const found = ownerOf(ctx, agent);
    if (!found) throw new CallError(403, `${agent} is not an agent of this cluster`, '');
    return found;
  };
  return {
    mcp: (input) =>
      refusing(async () => {
        const who = {
          kind: 'agent' as const,
          agent,
          owner: owner(),
          ...(input.companion ? { companion: input.companion } : {}),
        };
        return { message: await mcp.handle(who, input.thread, input.message) };
      }),
    companions: (input) =>
      refusing(() => {
        owner();
        setCompanions(ctx, agent, input.own, input.companions, input.repos);
        return { ok: true as const };
      }),
    report: (input) =>
      refusing(async () => {
        owner();
        await report(ctx, agent, input);
        return { ok: true as const };
      }),
    split: (input) =>
      refusing(async () => {
        owner();
        return split(ctx, agent, input);
      }),
    mention: (input) =>
      refusing(async () => {
        owner();
        await mentionReport(ctx, agent, input);
        return { ok: true as const };
      }),
  };
}
