# agent tools (TypeScript, being ported)

The TypeScript port of the agent image's Python commands: `image/agent-t3`, `image/t3state.py`, `image/t3schema.py`,
`image/limits.py`, `image/agent-updater`, `image/companion`, `image/docket-mcp`, `image/agent-config`,
`image/agent-git-worktree`, `image/agent-janitor`, `image/browser-mcp-lazy`, `image/docker-on-demand`,
`image/throttle/run.py` (tests in `image/tests/`). Each command is one `bun build` bundle in `/usr/local/bin`. It also
owns `image/Dockerfile` and `image/supervisord.conf` (Bun, the `queue` and `agent-worker` programs).

Uses: `@agentlab/t3db` (owns `limits.ts` there), `@agentlab/requests`, `@agentlab/contracts`, `@agentlab/queue`,
`@agentlab/cluster`, `@agentlab/files`, `@agentlab/log`.
