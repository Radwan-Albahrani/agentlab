// The cleanup of the host agent's worktrees and caches, when it is on (utils/hostagent.ts has the rules).
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { runtime, type WorktreeUse } from '@agentlab/core/runtime';
import { overCap } from '@agentlab/core/storage';
import { Context, Effect, Layer } from 'effect';
import { askAccounts } from '@/core/accounts-client.ts';
import { HostContext, type Host } from '@/core/host-context.ts';
import { measuredBudget } from '@/features/storage/index.ts';
import { DAY_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { ageText } from '@agentlab/core/text-rules';
import { IDLE_DAYS, inMs, T3_TREES, type Git } from './utils/hostagent.ts';
import { CleanupCachesService, type CleanupCaches } from './caches.service.ts';
import { CleanupWalkService, type Walk } from './walk.service.ts';

export interface CleanupHostagent {
  // The home's idle, safe T3 worktrees removed (`dry`: listed), each one an item; the rest listed as skipped with why.
  // `uses`: its chats' use of each, from its T3; undefined when it can't say.
  readonly pruneTrees: (
    git: Git,
    home: string,
    agent: string,
    uses: Map<string, WorktreeUse> | undefined,
    dry: boolean,
    now?: number,
    days?: number,
  ) => Effect.Effect<CleanupItem[]>;
  // The host agent's worktrees and caches, when it is on.
  readonly tidy: (dry: boolean, now?: number) => Effect.Effect<CleanupItem[]>;
}

export class CleanupHostagentService extends Context.Service<CleanupHostagentService, CleanupHostagent>()(
  'agentlab/cleanup/CleanupHostagentService',
) {
  static make(host: Host, caches: CleanupCaches, walk: Walk = CleanupWalkService.make()): CleanupHostagent {
    // Every worktree T3 made in the home.
    const t3Trees = (home: string): string[] => {
      const out: string[] = [];
      for (const project of walk.entries(join(home, T3_TREES))) {
        if (!project.dir) continue;
        for (const wt of walk.entries(project.path)) {
          if (wt.dir && statSync(join(wt.path, '.git'), { throwIfNoEntry: false })?.isFile()) out.push(wt.path);
        }
      }
      return out;
    };

    // Why the worktree `wt` stays, or '' when it may go.
    const keep = (git: Git, wt: string, use: WorktreeUse | undefined, now: number, days: number) =>
      Effect.gen(function* keeping() {
        const ask = (args: string[]) => Effect.promise(() => git(args));
        if (use?.running) return 'its chat is running';
        if (use && use.open > 0 && now - use.last < days * DAY_MS) {
          return `its chat ran ${ageText((now - use.last) / SECOND_MS)} ago`;
        }
        if (!use) {
          // no chat knows it: idle once git last changed it (its index, HEAD or reflog) IDLE_DAYS ago
          const dir = yield* ask(['-C', wt, 'rev-parse', '--absolute-git-dir']);
          if (dir.code !== 0 || dir.out.includes('\n')) return 'git cannot read it';
          const gitDir = dir.out.trim();
          const changed = Math.max(
            ...['index', 'HEAD', 'logs/HEAD'].map(
              (f) => statSync(join(gitDir, f), { throwIfNoEntry: false })?.mtimeMs ?? 0,
            ),
          );
          if (now - changed < days * DAY_MS) {
            return `no chat knows it, and git changed it ${ageText((now - changed) / SECOND_MS)} ago`;
          }
        }
        const status = yield* ask(['--no-optional-locks', '-C', wt, 'status', '--porcelain']); // a look writes nothing
        if (status.code !== 0) return 'git cannot read its changes';
        const changes = status.out.split('\n').filter(Boolean).length;
        if (changes) return `${changes} uncommitted or untracked changes`;
        const ahead = yield* ask(['-C', wt, 'rev-list', '--count', 'HEAD', '--not', '--remotes']);
        if (ahead.code !== 0 || !/^\d+$/.test(ahead.out.trim())) return 'git cannot read its commits';
        const n = Number(ahead.out.trim());
        if (n) return `${n} commits on no remote branch`;
        return '';
      });

    // `wt` removed with git, then its repository's worktree list pruned; '' or why not.
    const remove = (git: Git, wt: string): Effect.Effect<string> =>
      Effect.gen(function* removing() {
        const ask = (args: string[]) => Effect.promise(() => git(args));
        const common = yield* ask(['-C', wt, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
        if (common.code !== 0 || common.out.includes('\n')) return 'git cannot find its repository';
        const repo = dirname(common.out.trim());
        const gone = yield* ask(['-C', repo, 'worktree', 'remove', wt]);
        if (gone.code !== 0) return `git refused: ${gone.out.trim().split('\n').at(-1) ?? ''}`.slice(0, 200);
        yield* ask(['-C', repo, 'worktree', 'prune']);
        return '';
      });

    const pruneTrees: CleanupHostagent['pruneTrees'] = (
      git,
      home,
      agent,
      uses,
      dry,
      now = Date.now(),
      days = IDLE_DAYS,
    ) =>
      Effect.gen(function* pruning() {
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
          const why = yield* keep(git, wt, use, now, days);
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
          const bytes = walk.size(wt);
          const failed = yield* remove(git, wt);
          out.push(failed ? item(wt, 'failed', failed) : item(wt, 'cleaned', idle, bytes));
        }
        return out;
      });

    // The watcher's last measure says the host agent is past its cap.
    const overItsCap = (): boolean => {
      const budget = measuredBudget(host.store);
      return budget !== undefined && overCap(budget).some((p) => p.key === 'host-agent');
    };

    return {
      pruneTrees,
      tidy: (dry, now = Date.now()) =>
        Effect.gen(function* tidying() {
          const ha = host.cluster().host_agent;
          if (!ha?.folder) return [];
          const home = join(ha.folder, 'home');
          const git: Git = (args) => host.run(['git', ...args]);
          const uses = yield* Effect.promise(() =>
            askAccounts(host, ha.id, null, runtime.worktrees, {}).then(
              (r) => (r.known ? new Map(Object.entries(r.trees).map(([path, use]) => [path, inMs(use)])) : undefined),
              () => undefined,
            ),
          );
          const items = yield* pruneTrees(git, home, ha.id, uses, dry, now);
          return [...items, ...(yield* caches.trim(ha.folder, 'home', ha.id, dry, overItsCap(), now))];
        }),
    };
  }

  static readonly layer: Layer.Layer<
    CleanupHostagentService,
    never,
    HostContext | CleanupCachesService | CleanupWalkService
  > = Layer.effect(
    CleanupHostagentService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      const caches = yield* CleanupCachesService;
      const walk = yield* CleanupWalkService;
      return CleanupHostagentService.of(CleanupHostagentService.make(host, caches, walk));
    }),
  );
}
