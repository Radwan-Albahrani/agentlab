# hub backend (TypeScript, being ported)

The TypeScript port of the hub's backend (Python: `hub/*.py`, `hub/store/`, `hub/notify/`, tests in `hub/tests/`). The
web app stays in `hub/web` (React, liquid-glass-ui, vitest). Fastify; its own queue (`push`) for web push and Bark.

Docket is its own service now: the hub forwards Docket's routes to it (network `agentlab-docket`) with the gate's
proof, so the service scopes them itself, takes its `notify` calls (a teammate's @mention: a push and a Needs-you row,
counts only) and asks it for each viewer's Docket needs.

Uses: `@agentlab/cluster`, `@agentlab/scope` (checks proofs, scopes every route), `@agentlab/contracts` (calls agents,
companions, the host and Docket; owns `hub.ts`, what it serves the web app and Docket's `notify`), `@agentlab/t3db`,
`@agentlab/companion-store`, `@agentlab/queue`, `@agentlab/files`, `@agentlab/log`.
