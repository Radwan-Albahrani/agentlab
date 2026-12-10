// The agent's toolbox: the programs that keep its tools working, each started by its own command (entry/agent-tools):
// the lazy browser MCP server, the on-demand Docker proxy, the cloning `git worktree add`, the heavy-tool shim links
// and the update of the tools and T3 (the agent-worker's `tools-update` job). Most answer to an agent's own command
// line or protocol, so only the update, a job, writes a wide event.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/utils/errors.ts';
import { defaults as browserDefaults, LazyServer } from './utils/browser-mcp-lazy.ts';
import { main as dockerOnDemand } from './utils/docker-on-demand.ts';
import { main as gitWorktree } from './utils/git-worktree.ts';
import { main as shimSync } from './utils/shim-sync.ts';
import { check, settingsFrom, Waiter, type Step } from './utils/updater.ts';

export class ToolboxService extends Context.Service<
  ToolboxService,
  {
    readonly browser: Effect.Effect<void, CheckFailed>; // serves the MCP session on stdio until it ends
    readonly dockerProxy: Effect.Effect<void, CheckFailed>; // returns once it listens
    readonly worktree: (argv: readonly string[]) => Effect.Effect<number>; // `git worktree add`'s exit code
    readonly shims: Effect.Effect<never, CheckFailed>; // keeps the links, for as long as it runs
    readonly update: Effect.Effect<Step, CheckFailed>; // one check: the tools when due, then T3 and the pool
  }
>()('agentlab/toolbox/ToolboxService') {
  static readonly layer: Layer.Layer<ToolboxService> = Layer.sync(ToolboxService, () => {
    const settings = settingsFrom();
    const waiter = new Waiter(settings); // its state is on disk, so each check is a job of its own
    return ToolboxService.of({
      browser: Effect.tryPromise({ try: () => new LazyServer(browserDefaults()).serve(), catch: failing('browser') }),
      dockerProxy: Effect.tryPromise({ try: () => dockerOnDemand(), catch: failing('docker proxy') }),
      worktree: (argv) => Effect.sync(() => gitWorktree(argv)),
      shims: Effect.tryPromise({ try: () => shimSync(), catch: failing('shim sync') }),
      update: Effect.tryPromise({ try: () => check(settings, undefined, waiter), catch: failing('tools update') }).pipe(
        wide('agent.toolbox.update'),
      ),
    });
  });
}
