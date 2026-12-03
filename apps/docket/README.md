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

Its queue (`docket`): `dispatch` (each call to an agent: mention runs, run starts, decisions, stops, the owner's
comments to a working run; retried until the agent has it), `merge-ok` (the 6 s Undo), `notify` (to the hub),
`linear-sync` (a scheduler per board with Linear on) and `linear-push` (one change). A call whose last try failed shows
on its issue (`unreached.ts`: the run failed, the answer asked again, the mention failed in its thread), and only the
agent's owner sends it again from the hub, which puts the issue back to waiting on it.

An agent runs an issue without asking only on its owner's words: one a colleague, an agent or Linear wrote (or changed
since the owner last did or OK'd it) waits for the owner's Start, as the Python board's `approved_text` did.

Uses: `@agentlab/docket` (owns it), `@agentlab/contracts` (owns `docket.ts`, what the hub calls, and the service side
of `docket-link.ts`), `@agentlab/scope`, `@agentlab/cluster`, `@agentlab/queue`, `@agentlab/files`, `@agentlab/log`.

## Ported tests

The Python tests' behaviour, as it lives on in `apps/docket/test` (run against fake agents on the link and a fake
Linear; the queue tests need a Valkey at `AGENTLAB_TEST_QUEUE`). What runs inside the agent (pickup order within an
agent, the plan/PR/review/fix loop, risk checks, GitHub merges, the MCP relay and its registration in Claude Code and
Codex, companion bots' chats) is `apps/accounts`' to port; the service side of each is tested here.

| Python                                                                   | Here                                                    |
| ------------------------------------------------------------------------ | ------------------------------------------------------- |
| test_docket_issues: statuses, fields and history, sub-issues, relations  | boards.test.ts, issues.test.ts                          |
| test_docket_issues: bulk edits, comments, reactions, notices, views      | issues.test.ts, comments.test.ts, boards.test.ts        |
| test_docket: positions, renumbering, stage machine, moves out and back   | issues.test.ts, runs.test.ts                            |
| test_docket: unassigning asks to stop, settings, the API, admin counts   | runs.test.ts, boards.test.ts, routes.test.ts            |
| test_docketmcp: companion and own tool sets, scope, no merge or archive  | mcp.test.ts                                             |
| test_mentions: companion mentions, thread replies, owner-only, notices   | comments.test.ts                                        |
| test_mentions: an answer or a failure comes back                         | comments.test.ts (mentionReport)                        |
| test_pipeline: colleague start, text changed asks again, start/stop      | runs.test.ts, mcp.test.ts (start_work)                  |
| test_mentions: the owner's plain comment reaches a working run (steer)   | runs.test.ts                                            |
| test_linear: edits, deletes and shared companion comments reach Linear   | linear.test.ts                                          |
| test_pipeline: the whole run with merge Undo, WIP and priority, restarts | runs.test.ts, queue.test.ts (delayed merge-ok, retries) |
| the link (new): hello, refused key, lost link, removal                   | link.test.ts                                            |
| Linear (new, replaces image/accounts/linear.py)                          | linear.test.ts                                          |

Gone, with no data to migrate: the v1 board migration, old personas' migration and old cards' default fields.
