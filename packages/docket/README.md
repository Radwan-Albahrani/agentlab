# @agentlab/docket

What Docket's words mean wherever they are used: board kinds and roles, status roles, the MCP tools, pipeline stages
and their moves, asks, actors and assignees (a person, or a person's agent optionally in a companion's role),
identifiers and @mention handles. The Docket service (`apps/docket`) stores them, an agent (`apps/accounts`) works
issues and runs the card pipeline, the hub shows them, and the Docket link's contract is written in them.

The port adds the card pipeline as an XState machine (pure: guards and transitions; its side effects are jobs in the
agent's queue that send it their results). Docket's database, routes, MCP server and Linear sync are the service's
own (`apps/docket`), not this package's.
