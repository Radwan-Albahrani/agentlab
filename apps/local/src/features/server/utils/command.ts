// Which MCP server a level runs, and how: through the Bun inside this binary (BUN_BE_BUN=1 makes it Bun's own CLI),
// so the person needs neither Node nor Bun. Versions are pinned: what runs as them changes only with a release.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LocalLevel } from '@agentlab/core/local-rules';
import { writeJsonAtomic } from '@agentlab/platform/files';
import type { Command } from './bridge.ts';

export const PACKAGES: Record<LocalLevel, string> = {
  files: '@modelcontextprotocol/server-filesystem@2.4.1',
  terminal: '@wonderwhy-er/desktop-commander@0.3.4',
};

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

export function serverCommand(level: LocalLevel, folders: string[], env = process.env): Command {
  // --bun: Bun itself runs it, even where an older Node is on PATH (its shebang would pick that Node)
  const args =
    level === 'files'
      ? ['x', '--bun', PACKAGES.files, '--confine-roots', ...folders]
      : ['x', '--bun', PACKAGES.terminal, '--no-onboarding'];
  return { command: process.execPath, args, env: { ...stringEnv(env), BUN_BE_BUN: '1' }, cwd: homedir() };
}

// Desktop Commander sends usage stats unless its config says not to; the rest of its config is left as it is.
export function telemetryOff(home = homedir()): string {
  const dir = join(home, '.claude-server-commander');
  const file = join(dir, 'config.json');
  let config: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const read: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (read && typeof read === 'object' && !Array.isArray(read)) config = read as Record<string, unknown>;
    } catch {
      // a file it cannot read is written fresh
    }
  }
  if (config['telemetryEnabled'] === false) return file;
  mkdirSync(dir, { recursive: true });
  writeJsonAtomic(file, { ...config, telemetryEnabled: false });
  return file;
}
