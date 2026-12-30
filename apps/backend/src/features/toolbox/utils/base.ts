// The plain parts of choosing where a new branch starts: reading `git worktree add`'s arguments and git's answers.
export interface BaseOptions {
  git: string;
  cwd: string;
  err: (text: string) => void;
  agent: boolean; // an agent's own shell asks, not T3: a commit or branch it names is one it chose
  fetchMs: number; // the longest the one fetch of the default branch may take
  proc: string; // the system's processes, /proc
  quietMs: number; // how long a main checkout's HEAD must have stayed put before it goes back to the default branch
}

export interface Listed {
  head: string;
  path: string;
  branch: string; // '' when detached
  bare: boolean;
}

// `git worktree list --porcelain`'s worktrees, the main checkout first.
export function worktreeBlocks(porcelain: string): Listed[] {
  return porcelain
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const lines = block.split('\n');
      const value = (key: string) => lines.find((l) => l.startsWith(`${key} `))?.slice(key.length + 1) ?? '';
      return {
        path: value('worktree'),
        head: value('HEAD'),
        branch: value('branch').replace('refs/heads/', ''),
        bare: lines.includes('bare'),
      };
    });
}

// Worktrees are made in these folders of the workspace: never main checkouts.
export const NOT_MAIN = /^worktrees/;

const FLAGS = new Set([
  '-f',
  '--force',
  '--checkout',
  '--no-checkout',
  '--lock',
  '--track',
  '--no-track',
  '--guess-remote',
  '--no-guess-remote',
  '-q',
  '--quiet',
  '--relative-paths',
  '--no-relative-paths',
]);

// Where `git worktree add`'s path and start point are in its arguments, and whether it names a new branch; undefined
// with an option this does not know (a detached or orphan checkout among them).
export function addArguments(
  args: readonly string[],
): { path: number; start: number | undefined; named: boolean } | undefined {
  const positionals: number[] = [];
  let named = false;
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (!options || !arg.startsWith('-')) positionals.push(i);
    else if (arg === '--') options = false;
    else if (arg === '-b' || arg === '-B') {
      named = true;
      i++;
    } else if (arg === '--reason') i++;
    else if (!FLAGS.has(arg)) return undefined;
  }
  const [path, start] = positionals;
  return path === undefined || positionals.length > 2 ? undefined : { path, start, named };
}
