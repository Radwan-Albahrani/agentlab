// What a call to an agent that gave up shows, and what trying it again does: a mention's is the mentions feature's, every
// other call is a run's.
import type { Ctx } from '../../entry/docket/ctx.ts';
import { mentionRetrying, mentionUnreached } from '../../features/mentions/docket/index.ts';
import { retrying as runRetrying, unreached as runUnreached } from '../../features/runs/docket/index.ts';
import type { DispatchData } from './defs.ts';

export async function unreached(ctx: Ctx, d: DispatchData, why: string): Promise<void> {
  if (d.call === 'runMention') await mentionUnreached(ctx, d, why);
  else await runUnreached(ctx, d, why);
}

export function retrying(ctx: Ctx, d: DispatchData): void {
  if (d.call === 'runMention') mentionRetrying(ctx, d);
  else runRetrying(ctx, d);
}
