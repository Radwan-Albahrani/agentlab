# @agentlab/docket

Docket's words (board kinds and roles, status roles, the MCP tools, pipeline stages and their moves, asks, actors and
assignees, identifiers and @mention handles) are `@agentlab/core/docket-model`'s: the Docket service (`apps/docket`)
stores them, an agent (`apps/accounts`) works issues and runs the card pipeline, the hub shows them, and the Docket
link's contract is written in them.

This package holds the card pipeline as an XState machine (pure: guards and transitions; its side effects are jobs in the
agent's queue that send it their results). Docket's database, routes, MCP server and Linear sync are the service's
own (`apps/docket`), not this package's.
