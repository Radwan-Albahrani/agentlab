// Where T3 makes an agent's worktrees: its own worktreesDirectory setting, the one place that says so. agentlab fills it in
// while nobody chose one. image/agent-main-guard and image/agent-worktree-remove read the same setting in bash.
import { posix } from 'node:path';

export const T3_SETTINGS = '.t3/userdata/settings.json'; // in the home
export const T3_TREES = '.t3/worktrees'; // in the home: T3's default
export const WORKSPACE_TREES = '/workspace/worktrees'; // agentlab's choice for an agent

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

// The folder in use, as `home`'s owner sees it: the setting (~ is the home), else T3's default.
export function worktreesDirectory(settings: unknown, home: string): string {
  const set = record(settings)['worktreesDirectory'];
  if (typeof set !== 'string' || !set) return posix.join(home, T3_TREES);
  const path = set === '~' || set.startsWith('~/') ? posix.join(home, set.slice(1)) : set;
  return posix.isAbsolute(path) ? posix.normalize(path).replace(/(?<=.)\/$/, '') : posix.join(home, T3_TREES);
}

// The settings with agentlab's folder in, or undefined when the person chose one (or went back to the default, which T3
// remembers in previousWorktreesDirectories).
export function choosingWorktrees(settings: unknown, folder = WORKSPACE_TREES): Record<string, unknown> | undefined {
  const now = record(settings);
  const before = now['previousWorktreesDirectories'];
  if (now['worktreesDirectory'] || (Array.isArray(before) && before.length)) return undefined;
  return { ...now, worktreesDirectory: folder };
}
