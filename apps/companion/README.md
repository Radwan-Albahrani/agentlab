# companion (TypeScript, being ported)

The TypeScript port of `companion/` (Python: `companion/bot/`, `companion/reviewer/`, `companion.py`, `tables.py`,
`policy.py`, `settings_rule.py`, `base/run.py`, tests in `companion/tests*`). It is the template an agent's checkout
`/workspace/companions/<name>` is seeded from: this folder plus the packages it imports, as a workspace of its own.

Its queue (Valkey beside it, no network, a socket in `/queue`) runs turns, reviews (and review batches), outbox
deliveries, Docket hand-overs (a card's PR to review or merge as its GitHub App, fetched with the bridge's
`handovers` and answered with `handBack`; this replaces `bot/docketreviews.py`'s file box) and the periodic polls.
Docket @mentions of a companion run on its owner's agent, not here. Its launcher is baked into the base image and
imports only `node:*`.

Uses: `@agentlab/companion-store` (owns it), `@agentlab/contracts` (calls the bridge; owns `companion.ts`, what the hub
calls), `@agentlab/t3db`, `@agentlab/queue`, `@agentlab/cluster`, `@agentlab/files`, `@agentlab/log`.
