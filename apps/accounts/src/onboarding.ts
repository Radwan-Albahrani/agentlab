// Onboarding: the gate keeps T3 closed until it is done (one AI sign-in, then the owner's explicit finish).
import { existsSync, rmSync } from 'node:fs';
import type { z } from 'zod';
import type { Onboarding } from '@agentlab/contracts/accounts';
import * as connectors from './connectors.ts';
import type { Ctx } from './ctx.ts';
import { writeText } from './files.ts';
import type { SignIns } from './signin.ts';
import * as t3mcp from './t3mcp.ts';

export async function state(ctx: Ctx, signIns: SignIns): Promise<z.infer<typeof Onboarding>> {
  const claude = (await signIns.status('claude')).signedIn;
  const codex = (await signIns.status('codex')).signedIn;
  const ready = claude || codex;
  const steps = [
    { id: 'claude', done: claude, optional: false },
    { id: 'codex', done: codex, optional: false },
    {
      id: 'connectors',
      done:
        Object.keys(connectors.load(ctx)).some((k) => connectors.signedIn(ctx, k)) ||
        (t3mcp.ready(ctx) && t3mcp.readState(ctx).servers.some((s) => !s.off && s.signIn === 'signed-in')),
      optional: true,
    },
    { id: 'github', done: (await signIns.status('github')).signedIn, optional: true },
  ];
  return { done: ready && existsSync(ctx.paths.onboarded), ready, steps };
}

// '' when finished, else why not.
export async function finish(ctx: Ctx, signIns: SignIns): Promise<string> {
  const claude = (await signIns.status('claude')).signedIn;
  const codex = (await signIns.status('codex')).signedIn;
  if (!claude && !codex) return 'Sign in to Claude Code or Codex first.';
  writeText(ctx.paths.onboarded, `${new Date(ctx.now() * 1000).toISOString()}\n`);
  return '';
}

export function reset(ctx: Ctx): void {
  rmSync(ctx.paths.onboarded, { force: true });
}
