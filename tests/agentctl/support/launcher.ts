// What the launcher's tests share: the launcher (cli/agentctl), a way to run a command, and where the packages are cached.
// Self-contained (no workspace packages), so it runs in any checkout.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const REPO = resolve(import.meta.dir, '..', '..', '..');
// the checkout's own Bun: a release built from it fetches any other
export const BUN_VERSION = readFileSync(join(REPO, '.bun-version'), 'utf8').trim();

export const LAUNCHER = join(REPO, 'cli', 'agentctl');
export const IN_GIT = Bun.spawnSync(['git', '-C', REPO, 'rev-parse', 'HEAD']).exitCode === 0;
// the cache the tests that don't look at the launcher's own share, so each install is not a download
export const WARM_CACHE = process.env['BUN_INSTALL_CACHE_DIR'] ?? join(homedir(), '.bun', 'install', 'cache');

export function run(cmd: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const p = Bun.spawnSync(cmd, { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  return { code: p.success ? 0 : p.exitCode || 1, out: p.stdout.toString() + p.stderr.toString() };
}
