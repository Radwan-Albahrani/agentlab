// The one-shot message shown atop the Accounts page (set by a background step, taken by the next page load).
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Ctx } from '../../../entry/accounts/ctx.ts';

export function flash(ctx: Ctx, message: string): void {
  writeFileSync(ctx.paths.flash, message);
}

export function takeFlash(ctx: Ctx): string {
  try {
    const message = readFileSync(ctx.paths.flash, 'utf8');
    rmSync(ctx.paths.flash, { force: true });
    return message;
  } catch {
    return '';
  }
}
