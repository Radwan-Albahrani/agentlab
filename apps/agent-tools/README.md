# agent tools

The agent image's commands, each one `bun build` bundle in the release's `bin/`, linked from `/usr/local/bin` (`src/build.ts`, run by the release's
Bun at `/opt/agentlab/bun/bun`): `agent-t3` (what the host asks about the agent's T3 chats), `agent-config`,
`agent-git-worktree` (the `git worktree add` shim's target), `agent-shim-sync` (the throttle shims), `agent-throttle-run`
(the shims' admission client), `agent-worker` (the agent queue's worker: the tool `update` schedule, which moves each
CLI to its newest release a week old and rolls back one that fails its check (`src/tools.ts`), and the janitor of
idle processes), `browser-mcp-lazy`, `companion`, `docker-on-demand` and `docket-mcp` (the stdio relay to Docket's
tools). [`image/`](../../image/README.md) puts them in the image beside the supervisord programs that run them.

`tests/agent-tools/toolbox/unit/image-scripts.test.ts` tests the image's scripts that stay shell (`tools.sh`, the Docker engine wrappers,
`use-t3-threads`, the RTK wrappers, the emulator's non-dumpable preload) and what the Dockerfile and supervisord.conf promise.

Uses: `@agentlab/t3/db` (owns `limits.ts` there), `@agentlab/core`, `@agentlab/platform` (`requests`, `queue`,
`releases`, `cluster`, `files`, `log`).

Tests: `bun test apps/agent-tools`.
