// The host agent's home (<data>/hostagent/home) grows outside any agent's disk: every T3 chat in a worktree leaves a
// checkout with its node_modules, and its tools' caches grow. The cleanup removes a T3 worktree once it is idle (its
// chats archived or deleted, or none ran for IDLE_DAYS) and safe (nothing uncommitted, untracked or on no remote), and
// trims its caches. The host agent is root's own, so git runs on its repositories directly (hostagent.service.ts).
import { DAY } from '@agentlab/platform/utils/time';

export const IDLE_DAYS = 7;
export const T3_TREES = '.t3/worktrees'; // in the home: <project>/<name>

// git on a repository: its exit code and combined output
export type Git = (args: string[]) => Promise<{ code: number; out: string }>;

export const ago = (s: number): string =>
  s >= 2 * DAY ? `${Math.floor(s / DAY)} days` : `${Math.max(1, Math.round(s / 3600))} h`;
