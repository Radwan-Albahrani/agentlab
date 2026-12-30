// Reading a repository's own list of worktrees (.git/worktrees/<name>/gitdir) as data: an agent wrote it, so only a path
// inside that agent's workspace or home counts.
import { posix } from 'node:path';

export const HOME = '/home/agent';
export const PLACES = ['workspace', 'home'] as const; // the agent's folders on the host, below its root
export const KIT_DATA = `${HOME}/.agentlab/`; // agentlab's own: its worktrees are never idle-cleaned
export const REPO_DEPTH = 4; // how far below the workspace or home a repository is looked for

const INSIDE: Readonly<Record<(typeof PLACES)[number], string>> = { workspace: '/workspace', home: HOME };

// The agent-side path of the folder `rel` below its `place`.
export function inAgent(place: (typeof PLACES)[number], rel: string): string {
  return posix.join(INSIDE[place], rel);
}

// An agent-side path below the agent's root on the host; undefined outside its workspace and home.
export function belowRoot(path: string): string | undefined {
  const at = posix.normalize(path);
  const place = PLACES.find((p) => at.startsWith(`${INSIDE[p]}/`));
  return place && `${place}${at.slice(INSIDE[place].length)}`;
}

// The worktree a gitdir entry names (absolute, or relative to the entry's own folder `admin`), agent-side; undefined when
// it isn't a worktree's .git, is outside the agent's files or is agentlab's own.
export function listed(admin: string, entry: string): string | undefined {
  const line = entry.replace(/\r?\n$/, '');
  if (!line || /[\0\n]/.test(line)) return undefined;
  const git = posix.resolve(admin, line);
  if (posix.basename(git) !== '.git') return undefined;
  const tree = posix.dirname(git);
  return belowRoot(tree) && !`${tree}/`.startsWith(KIT_DATA) ? tree : undefined;
}
