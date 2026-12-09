// The agent's own model calls for a companion: one read-only call on T3's default provider, and a finished review's
// chat letting go of its worktrees.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { levelOf, type Effort, type Tier } from '@agentlab/core/models';
import { readJsonLoose } from '@agentlab/platform/files';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import type { Ctx } from '../../../entry/accounts/ctx.ts';

function claudeEnv(ctx: Ctx): Record<string, string | undefined> {
  // a bare `claude` call misses Claude's own settings env (the account pool's address): --setting-sources '' drops it
  const settings = readJsonLoose(ctx.paths.claudeSettings);
  const extra = isRecord(settings) && isRecord(settings['env']) ? settings['env'] : {};
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [k, v] of Object.entries(extra)) env[k] = str(v);
  return env;
}

// One read-only model call on T3's default provider, on a tier (the owner's triage tier unless asked) at an effort.
export async function triage(
  ctx: Ctx,
  prompt: string,
  tier?: Tier,
  effort?: Effort,
): Promise<{ ok: boolean; text: string }> {
  const resolved = await Effect.runPromise(ctx.t3.client().tiers);
  const asked = tier ?? ctx.t3.modelSettings().uses.triage;
  if (!resolved) return { ok: false, text: 'T3 reports no model yet' };
  const chosen = resolved.tiers[asked];
  const level = levelOf(chosen, effort ?? (asked === 'quick' ? 'lowest' : undefined));
  const driver = resolved.driver;
  if (driver === 'claudeAgent') {
    // no MCP servers, settings, tools or saved session: about 2 s instead of 4-7
    const argv = [
      'claude',
      '-p',
      '--model',
      chosen.model,
      ...(level ? ['--effort', level] : []),
      '--max-turns',
      '1',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--tools',
      '',
      '--no-session-persistence',
    ];
    const r = await ctx.sh.exec(argv, { input: prompt, cwd: '/tmp', env: claudeEnv(ctx), timeoutMs: 120_000 });
    const text = r.stdout.trim();
    return { ok: r.code === 0 && Boolean(text), text: text || r.stderr.slice(-300) };
  }
  if (driver !== 'codex') return { ok: false, text: `no headless model call for the ${driver} provider` };
  const out = join('/tmp', `triage-${process.pid}-${crypto.randomUUID()}.txt`);
  try {
    const argv = [
      'codex',
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '-s',
      'read-only',
      '-m',
      chosen.model,
      ...(level ? ['-c', `model_reasoning_effort="${level}"`] : []),
      '-o',
      out,
      '-',
    ];
    const r = await ctx.sh.exec(argv, { input: prompt, cwd: '/tmp', timeoutMs: 120_000 });
    const text = existsSync(out) ? readFileSync(out, 'utf8') : '';
    return { ok: r.code === 0 && Boolean(text), text: text || r.stderr.slice(-300) };
  } finally {
    rmSync(out, { force: true });
  }
}

// The release job: the worktrees of a finished review's chat and its workers, dropped keeping nothing.
export function releaseWorktrees(ctx: Ctx, thread: string): Promise<string> {
  return Effect.runPromise(ctx.t3.client().release(thread));
}
