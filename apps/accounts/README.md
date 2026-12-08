# Accounts

The agent's Accounts app: sign-ins, connectors, pairing, devices, onboarding, the hub card, the account pool, code
mode, the resumer and the companion bridge's server. Fastify inside the agent container on :8790, run from
`/opt/agentlab/app` by the image's Bun (or on the host for the host agent, from the release, with its own workspace and
supervisord). [`image/README.md`](../../image/README.md) describes what each part does for the agent.

Docket itself is a cluster service now (`apps/docket`). The agent's side of it lives in `src/docket/`: the Docket
link's agent end (served at `/api/docket/link`, the service dials in), the local MCP relay endpoint the chats'
`docket-mcp` talks to (it adds the chat's companion from the thread grants and passes each message over the link),
mention runs (a T3 chat in the companion's role), and the card pipeline (the XState machine in `src/docket/pipeline-machine.ts`:
plan, worktree, draft PR, review by the companion through the bridge or by the agent, fixes, and the merge once the
owner said yes, always as the owner through the agent's own sign-in, never a companion's GitHub App) reporting each
stage back over the link. The owner's comments on a running card reach its work chat (`docket-steer.ts`). The
companion record (role, prompt, model, connectors, bot) stays here in `~/.config/agent/companions.json`; its Docket
part (handle, tools) is sent to the service.

Its queue is the agent's own (Valkey inside the container, `/run/agent/queue.sock`): `pipeline-step`, `mention-run`,
`docket-report` (retried until the service has it), `resume`, `release`. Code mode's connector retries stay a loop in
the `code-mode` service, a process of its own.

First start after the Python Accounts app (`src/migrate.ts`, once each, backups in `~/.local/state/agent/accounts/.pre-ts/`): the Python resumer's
chats still to be nudged become delayed `resume` jobs; from the Python Docket's files only the companion parts are
read (old personas into companions.json when it was never made, the agent's own chats' tools, the thread grants). Its
boards are not carried over and none of its files is changed or deleted. Keys, settings and companions.json are kept
as they are.

Uses: `@agentlab/core` (serves `bridge.ts`, the agent side of `docket-link.ts` and `docket-steer.ts`; owns
`accounts.ts` and `mcp.ts`; `docket-repo.ts`), `@agentlab/t3`, `@agentlab/platform` (`queue`, `files`, `log`,
`review`).
