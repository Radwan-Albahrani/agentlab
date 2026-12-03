# hub backend (TypeScript, being ported)

The TypeScript port of the hub's backend (Python: `hub/*.py`, `hub/store/`, `hub/notify/`, tests in `hub/tests/`). The
web app stays in `hub/web` (React, liquid-glass-ui, vitest). Fastify; its own queue (`push`) for web push and Bark.

Docket is its own service now: the hub forwards Docket's routes to it (network `agentlab-docket`) with the gate's
proof, so the service scopes them itself, takes its `notify` calls (a teammate's @mention: a push and a Needs-you row,
counts only) and asks it for each viewer's Docket needs.

Uses: `@agentlab/cluster`, `@agentlab/scope` (checks proofs, scopes every route), `@agentlab/contracts` (calls agents,
companions, the host and Docket; owns `hub.ts`, what it serves the web app and Docket's `notify`), `@agentlab/t3db`,
`@agentlab/companion-store`, `@agentlab/queue`, `@agentlab/files`, `@agentlab/log`.

## Data it carries over

Nothing is rewritten: VAPID keys and push subscriptions (`push/`), Bark settings and history (`notify/`), snoozes
(`inbox/`), `display.json`, the secrets and each companion's `settings.json` are read and written in the Python hub's
bytes, names and modes. Each companion's `config.db` gains Drizzle's journal on the first start (`src/migrate.ts`,
recorded in `<data>/.migrations.json`), its tables unchanged and the Python file copied first to
`<companions>/<name>/.pre-ts/<step>/config.db`. The Python hub's watcher request files for Manage agents are gone:
those are host jobs now (`contracts/host.ts`).

## Ported tests

`bun test apps/hub` (the queue tests need a Valkey at `AGENTLAB_TEST_QUEUE`; without one they are skipped).

| Python (`hub/tests/`)     | TypeScript (`apps/hub/test/`)                                                                                                  | Not carried over, and why                                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test_hub.py` `Access`    | `access.test.ts`; the case, search and summary cases in `screens.test.ts` `home`                                               |                                                                                                                                                                                                                                                   |
| `Scope`                   | `scope.test.ts`                                                                                                                |                                                                                                                                                                                                                                                   |
| `Screens`                 | `screens.test.ts` (home, storage, services and secrets, agents, needs), `companions.test.ts` `chat apps` and `cases and tasks` | `a channels table from an older bot reads without features`: a companion's database is brought to its schema by the companion itself (`@agentlab/companion-store`), so no older table reaches the hub                                             |
| `CompanionDb`             | `companions.test.ts` `cases and tasks`                                                                                         | `an older bot db reads what it has` is now "a database the companion hasn't brought up to date yet reads as empty, never fails", for the same reason                                                                                              |
| `Pings`, `T3Reads`        | `t3.test.ts`                                                                                                                   |                                                                                                                                                                                                                                                   |
| `Routes`                  | `routes.test.ts`                                                                                                               | deploy, remove and Manage agents are host jobs over `contracts/host.ts`, not watcher request files; plus "nothing changes while the host watcher is not running"                                                                                  |
| `Files`                   | `files.test.ts`                                                                                                                | `a queued job is one whole file`: Manage agents jobs are BullMQ jobs of the host's queue; plus the first-start migration over Python-shaped files                                                                                                 |
| `HubReads`                | `golden.test.ts` (the screens against the Python hub's `golden_screens.json`), `reads.test.ts`                                 |                                                                                                                                                                                                                                                   |
| `test_push.py`            | `push.test.ts`, `queue.test.ts`                                                                                                | plus Bark through the queue, a refused push tried again, a gone device failed without retries                                                                                                                                                     |
| `test_whatsapp_people.py` | `whatsapp.test.ts`                                                                                                             |                                                                                                                                                                                                                                                   |
| `test_docket.py`          | `docket.test.ts`                                                                                                               | Docket is its own service: boards, issues, comments, mentions, tool grants and what an admin sees are `apps/docket`'s tests; the hub's part is forwarding with the gate's proof, Home's Needs-you rows from `needs(viewer)` and Docket's `notify` |
| (new)                     | `contract.test.ts`, `queue.test.ts`                                                                                            | the hub's contract (`contracts/hub.ts`); held approvals and their Undo, failed asks retried or dismissed                                                                                                                                          |
