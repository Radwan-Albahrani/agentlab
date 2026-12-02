# Docket service (TypeScript, new)

Docket as a standalone issue tracker for the whole cluster: team boards its members share (roles owner, member,
viewer per board) and each person's private boards (theirs alone; admins get counts, never contents). Issues are
assigned to people or to a person's agent, optionally in one of its companions' roles. Linear sync is optional, per
board. Its own deploy target: the `agentlab-docket` stack (container `docket`, its own Valkey `docket-queue` with no
network), its own database (`<data>/docket/docket.db`, Drizzle on `bun:sqlite`), its own secrets
(`<data>/secrets/docket/`: each agent's link key, each board's Linear key).

Reference, not contract (nobody uses Docket yet, so nothing is migrated): `image/accounts/docket.py`, `docketapi.py`,
`docketmcp.py`, `mentions.py`, the Docket half of `pipeline.py`, `hub/routes.py`'s Docket routes and `hub/needs.py`'s
Docket needs. `image/accounts/linear.py` is half-finished work replaced by `@linear/sdk`.

- People reach it only through the hub (network `agentlab-docket`, the hub and this service alone), which forwards the
  gate's proof; the service checks the proof itself and scopes every route from it.
- Agents are reached through the Docket link (`@agentlab/contracts/docket-link`): the service dials into each agent's
  Accounts app over the agent's own network, because an agent may not open connections to shared services. An agent
  sees and works only issues assigned to it and boards its owner gave it, with the tools its owner turned on (a
  companion's own set in that companion's chats), all checked here. The MCP server lives here; agents relay to it.
- @mentions of people notify them in their hub (a push and a Needs-you row, counts only); @mentions of companions
  run on the mentioning person's own agent. The card pipeline runs in the assignee agent and reports back here; a
  merge waits for the agent owner's OK and a 6 s Undo (a delayed job here, removed by Undo).

Its queue (`docket`): `dispatch` (each call to an agent: mention runs, run starts, decisions, stops; retried until the
agent has it), `merge-ok` (the 6 s Undo), `notify` (to the hub), `linear-sync` (a scheduler per board with Linear on)
and `linear-push` (one change).

Uses: `@agentlab/docket` (owns it), `@agentlab/contracts` (owns `docket.ts`, what the hub calls, and the service side
of `docket-link.ts`), `@agentlab/scope`, `@agentlab/cluster`, `@agentlab/queue`, `@agentlab/files`, `@agentlab/log`.
