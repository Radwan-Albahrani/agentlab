# Accounts (TypeScript, being ported)

The TypeScript port of the agent's Accounts app (Python: `image/accounts/*.py`, tests in `image/tests/`): sign-ins,
connectors, pairing, devices, onboarding, the hub card, the account pool, code mode, the resumer and the companion
bridge's server. Fastify inside the agent container on :8790.

Docket itself is a cluster service now (`apps/docket`). The agent's side of it lives in `src/docket/`: the Docket
link's agent end (served at `/api/docket/link`, the service dials in), the local MCP relay endpoint the chats'
`docket-mcp` talks to (it adds the chat's companion from the thread grants and passes each message over the link),
mention runs (a T3 chat in the companion's role), and the card pipeline (the XState machine from `@agentlab/docket`:
plan, worktree, draft PR, review by the companion through the bridge or by the agent, fixes, merge once the owner said
yes) reporting each stage back over the link. The companion record (role, prompt, model, connectors, bot) stays here
in `~/.config/agent/companions.json`; its Docket part (handle, tools) is sent to the service.

Its queue is the agent's own (Valkey inside the container, `/run/agent/queue.sock`): `pipeline-step`, `mention-run`,
`docket-report` (retried until the service has it), `resume`, `release`, `code-mode-retry`.

Uses: `@agentlab/contracts` (serves `bridge.ts` and the agent side of `docket-link.ts`; owns `accounts.ts`),
`@agentlab/docket`, `@agentlab/t3db`, `@agentlab/queue`, `@agentlab/cluster`, `@agentlab/files`, `@agentlab/log`.
