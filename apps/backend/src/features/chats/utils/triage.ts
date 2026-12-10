// How the agent's one read-only model call is made: the command of each provider, and what it answers when none can.
import type { Effort } from '@agentlab/core/models';

export interface TriageAnswer {
  ok: boolean;
  text: string;
}

// no MCP servers, settings, tools or saved session: about 2 s instead of 4-7
export const claudeArgv = (model: string, level: string | undefined): string[] => [
  'claude',
  '-p',
  '--model',
  model,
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

export const codexArgv = (model: string, level: string | undefined, out: string): string[] => [
  'codex',
  'exec',
  '--skip-git-repo-check',
  '--ephemeral',
  '-s',
  'read-only',
  '-m',
  model,
  ...(level ? ['-c', `model_reasoning_effort="${level}"`] : []),
  '-o',
  out,
  '-',
];

// The drivers that have a headless call above.
export const HEADLESS: readonly string[] = ['claudeAgent', 'codex'];

// The effort a call runs at: the one asked for, else the lowest for the quick tier.
export const effortFor = (asked: string, effort: Effort | undefined): Effort | undefined =>
  effort ?? (asked === 'quick' ? 'lowest' : undefined);
