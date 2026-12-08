// The host agent's home (<data>/hostagent/home) grows outside any agent's disk: every T3 chat in a worktree leaves a
// checkout with its node_modules, and its tools' caches grow. The cleanup removes a T3 worktree once it is idle (its
// chats archived or deleted, or none ran for IDLE_DAYS) and safe (nothing uncommitted, untracked or on no remote), and
// trims its caches (caches.ts). The host agent is root's own, so git runs on its repositories directly.
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { runtime, type WorktreeUse } from '@agentlab/core/runtime';
import { overCap } from '@agentlab/core/storage';
import { askAccounts } from '../../../../utils/accounts-client.ts';
import type { Host } from '../../../../entry/host/context.ts';
import { measuredBudget } from '../../../storage/index.ts';
import { DAY } from './age.ts';
import { trimCaches } from './caches.ts';
import { entries, size } from './walk.ts';

export const IDLE_DAYS = 7;
export const T3_TREES = '.t3/worktrees'; // in the home: <project>/<name>

type Git = (args: string[]) => Promise<{ code: number; out: string }>;

// Every worktree T3 made in the home.
export function t3Trees(home: string): string[] {
  const out: string[] = [];
  for (const project of entries(join(home, T3_TREES))) {
    if (!project.dir) continue;
    for (const wt of entries(project.path)) {
      if (wt.dir && statSync(join(wt.path, '.git'), { throwIfNoEntry: false })?.isFile()) out.push(wt.path);
    }
  }
  return out;
}

const ago = (s: number): string =>
  s >= 2 * DAY ? `${Math.floor(s / DAY)} days` : `${Math.max(1, Math.round(s / 3600))} h`;

// Why the worktree `wt` stays, or '' when it may go.
export async function keep(
  git: Git,
  wt: string,
  use: WorktreeUse | undefined,
  now: number,
  days = IDLE_DAYS,
): Promise<string> {
  if (use?.running) return 'its chat is running';
  if (use && use.open > 0 && now - use.last < days * DAY) return `its chat ran ${ago(now - use.last)} ago`;
  if (!use) {
    // no chat knows it: idle once git last changed it (its index, HEAD or reflog) IDLE_DAYS ago
    const dir = await git(['-C', wt, 'rev-parse', '--absolute-git-dir']);
    if (dir.code !== 0 || dir.out.includes('\n')) return 'git cannot read it';
    const gitDir = dir.out.trim();
    const changed = Math.max(
      ...['index', 'HEAD', 'logs/HEAD'].map(
        (f) => (statSync(join(gitDir, f), { throwIfNoEntry: false })?.mtimeMs ?? 0) / 1000,
      ),
    );
    if (now - changed < days * DAY) return `no chat knows it, and git changed it ${ago(now - changed)} ago`;
  }
  const status = await git(['--no-optional-locks', '-C', wt, 'status', '--porcelain']); // a look writes nothing
  if (status.code !== 0) return 'git cannot read its changes';
  const changes = status.out.split('\n').filter(Boolean).length;
  if (changes) return `${changes} uncommitted or untracked changes`;
  const ahead = await git(['-C', wt, 'rev-list', '--count', 'HEAD', '--not', '--remotes']);
  if (ahead.code !== 0 || !/^\d+$/.test(ahead.out.trim())) return 'git cannot read its commits';
  const n = Number(ahead.out.trim());
  if (n) return `${n} commits on no remote branch`;
  return '';
}

// `wt` removed with git, then its repository's worktree list pruned; '' or why not.
async function remove(git: Git, wt: string): Promise<string> {
  const common = await git(['-C', wt, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common.code !== 0 || common.out.includes('\n')) return 'git cannot find its repository';
  const repo = dirname(common.out.trim());
  const gone = await git(['-C', repo, 'worktree', 'remove', wt]);
  if (gone.code !== 0) return `git refused: ${gone.out.trim().split('\n').at(-1) ?? ''}`.slice(0, 200);
  await git(['-C', repo, 'worktree', 'prune']);
  return '';
}

// The home's idle, safe T3 worktrees removed (`dry`: listed), each one an item; the rest listed as skipped with why.
export async function pruneTrees(
  git: Git,
  home: string,
  agent: string,
  uses: Map<string, WorktreeUse> | undefined, // its chats' use of each, from its T3; undefined when it can't say
  dry: boolean,
  now = Date.now() / 1000,
  days = IDLE_DAYS,
): Promise<CleanupItem[]> {
  const trees = t3Trees(home);
  if (!trees.length) return [];
  const item = (wt: string, outcome: CleanupItem['outcome'], why: string, bytes = 0): CleanupItem => ({
    kind: 'worktree',
    agent,
    name: wt.slice(join(home, T3_TREES).length + 1),
    outcome,
    why,
    bytes,
  });
  if (!uses) return trees.map((wt) => item(wt, 'skipped', "T3's database cannot be read"));
  const out: CleanupItem[] = [];
  for (const wt of trees) {
    const use = uses.get(wt);
    const why = await keep(git, wt, use, now, days);
    if (why) {
      out.push(item(wt, 'skipped', why));
      continue;
    }
    const idle = use
      ? use.open
        ? `no chat ran in it for ${days} days`
        : 'its chats are archived or deleted'
      : 'no chat knows it';
    if (dry) {
      out.push(item(wt, 'cleaned', idle));
      continue;
    }
    const bytes = size(wt);
    const failed = await remove(git, wt);
    out.push(failed ? item(wt, 'failed', failed) : item(wt, 'cleaned', idle, bytes));
  }
  return out;
}

// The watcher's last measure says the host agent is past its cap.
export function overItsCap(host: Host): boolean {
  const budget = measuredBudget(host.store);
  return budget !== undefined && overCap(budget).some((p) => p.key === 'host-agent');
}

// The host agent's worktrees and caches, when it is on.
export async function tidyHostAgent(host: Host, dry: boolean, now = Date.now() / 1000): Promise<CleanupItem[]> {
  const ha = host.cluster().host_agent;
  if (!ha?.folder) return [];
  const home = join(ha.folder, 'home');
  const git: Git = (args) => host.run(['git', ...args]);
  const uses = await askAccounts(host, ha.id, null, runtime.worktrees, {}).then(
    (r) => (r.known ? new Map(Object.entries(r.trees)) : undefined),
    () => undefined,
  );
  const items = await pruneTrees(git, home, ha.id, uses, dry, now);
  return [...items, ...trimCaches(ha.folder, 'home', ha.id, dry, overItsCap(host), now)];
}
