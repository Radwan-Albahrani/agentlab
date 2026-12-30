# agent tools

The agent image's commands, each one `bun build` bundle in the release's `bin/`, linked from `/usr/local/bin` (`scripts/build-agent-tools.ts`, run by the release's
Bun at `/opt/agentlab/bun/bun`; each command is an entry in `src/entry/agent-tools/` that dispatches to its feature):
`agent-config`,
`agent-git-worktree` (`add` for the git shim's `git worktree add`, `branch` for the branch T3 makes for one, `follow`
for the worker's `keep-main`, `fill` for a worktree without packages, from the
image's post-checkout hook and before an install, `keep` after a full install; see "New worktrees have their packages" in
[architecture](../../../docs/architecture.md#storage)), `agent-shim-sync` (the throttle shims), `agent-throttle-run`
(the shims' admission client, the agent's end of the spool handshake in `features/throttle`), `agent-worker` (the agent
queue's worker: the tool `update` schedule of `features/toolbox`, which moves each CLI to its newest release a week old
and rolls back one that fails its check, and the idle-process janitor of `features/cleanup`), `browser-mcp-lazy`, `companion`, `docker-on-demand`, `docket-mcp` (the stdio relay to Docket's
tools) and `review-guard` (the PreToolUse hook of Claude Code and Codex that keeps a review chat from writing to GitHub, pushing or
messaging anyone, `features/review-guard`; its rules are `@agentlab/platform/review/guard-rules`) and `shared-build`
(finished builds handed in and fetched, `features/builds`). [`image/`](../../../image/README.md) puts them in the image beside the supervisord programs that run them.

`tests/backend/toolbox/unit/image-scripts.test.ts` tests the image's scripts that stay shell (`tools.sh`, the Docker engine wrappers,
`use-t3-threads`, the RTK wrappers, the emulator's non-dumpable preload) and what the Dockerfile and supervisord.conf promise.

Uses: `@agentlab/core`, `@agentlab/platform` (`requests`, `queue`,
`releases`, `cluster`, `files`, `log`).

Tests: `TESTS=tests/backend/toolbox scripts/check.sh tests` (the commands' entry files are `src/entry/agent-tools/`).
