// The agent's supervisord programs the Accounts app starts and stops: the account pool, code mode.
import type { Ctx } from '../entry/accounts/ctx.ts';

// Starts or stops program so it runs exactly when `on`.
export async function supervise(ctx: Ctx, program: string, on: boolean): Promise<void> {
  const supervisor = ['supervisorctl', '-c', ctx.env.supervisorConf];
  const status = (await ctx.sh.exec([...supervisor, 'status', program])).stdout;
  const running = status.includes('RUNNING') || status.includes('STARTING');
  if (on !== running) await ctx.sh.exec([...supervisor, on ? 'start' : 'stop', program]);
}
