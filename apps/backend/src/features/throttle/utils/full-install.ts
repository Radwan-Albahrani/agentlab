// Which throttled commands leave a whole install behind, so agent-git-worktree can keep its packages for other worktrees.

// Flags that install only part of what the lockfile holds, or somewhere else.
const PARTIAL =
  /^(--filter|-F|--production|--prod|-p|-P|--omit|--only|--dev|-D|--lockfile-only|--package-lock-only|--dry-run|--ignore-scripts|--global|-g|--cwd|--prefix|--dir|--workspace|--no-optional)(=|$)/;

export function isFullInstall(tool: string, args: readonly string[], env: Record<string, string | undefined>): boolean {
  const [command, ...rest] = args.filter((a) => !a.startsWith('-'));
  const installs =
    command === undefined ? tool === 'yarn' : ['install', 'i', 'ci'].includes(command) && rest.length === 0;
  const managed = ['bun', 'npm', 'pnpm', 'yarn'].includes(tool);
  return managed && installs && env['NODE_ENV'] !== 'production' && !args.some((a) => PARTIAL.test(a));
}

// Whether a worktree without packages should be given the kept ones before this command; npm's and pnpm's `ci` delete them.
export function gainsFromPackages(
  tool: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
): boolean {
  return isFullInstall(tool, args, env) && (tool === 'bun' || !args.includes('ci'));
}
