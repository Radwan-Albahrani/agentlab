// The mentions feature's old functions as the parts that are not on Effect yet (and the tests) call them.
import type { Ctx } from '@/entry/docket/ctx.ts';
import type { MentionCall, MentionReport } from '@/features/mentions/index.ts';
import { go, goAsync } from './run.ts';

export const askCompanion = (ctx: Ctx, a: Parameters<Ctx['services']['mentionViews']['ask']>[0]) =>
  goAsync(ctx.services.mentionViews.ask(a));
export const mentionReport = (ctx: Ctx, agent: string, input: MentionReport) =>
  goAsync(ctx.services.mentionViews.report(agent, input));
export const mentionsOf = (ctx: Ctx, issue: string) => go(ctx.services.mentionViews.mentionsOf(issue));
export const mentionUnreached = (ctx: Ctx, d: MentionCall, why: string) =>
  goAsync(ctx.services.mentionViews.unreached(d, why));
export const mentionRetrying = (ctx: Ctx, d: MentionCall): void => {
  go(ctx.services.mentionViews.retrying(d));
};
