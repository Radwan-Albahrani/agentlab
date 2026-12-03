# companion (TypeScript)

The TypeScript port of `companion/` (Python: `companion/bot/`, `companion/reviewer/`, `companion.py`, `tables.py`,
`policy.py`, `settings_rule.py`, `base/run.py`, tests in `companion/tests*`). It is the template an agent's checkout
`/workspace/companions/<name>` is seeded from: this folder plus the packages it imports, as a workspace of its own.
Nothing renders or runs it yet: the cutover switches the companion image and its rendering to it.

Uses: `@agentlab/companion-store` (owns it: companion.db and config.db, the settings rule, the notice policy),
`@agentlab/contracts` (calls the bridge; owns `hub-companion.ts`, what the hub calls), `@agentlab/t3db`,
`@agentlab/queue`, `@agentlab/cluster`, `@agentlab/files`, `@agentlab/log`.

## How it runs

- `launcher/launcher.ts` is baked into the base image and imports only `node:*`: it stays down while secrets are
  missing, copies the read-only checkout to `/data/run/<commit>/`, links the image's `node_modules` when the lock is
  the template's (else `bun install --frozen-lockfile`), runs `bun src/main.ts` with the status file, and removes the
  Python `/data/venv` after the first start that stays up a minute.
- `src/main.ts`: the first start's migration (`migrate.ts`), the chat apps' transports (`chat/slack.ts`,
  `chat/telegram.ts`, `chat/whatsapp.ts` behind `chat/index.ts`), every handler (`wiring.ts`), the queue's workers and
  schedulers, the hub's API (`api.ts`), then the 1.5 s sensing pass over followed tasks. The pass decides; what it
  decides to do runs as jobs.
- The queue is the stack's own Valkey (no network, a socket in `/queue`, `AGENTLAB_QUEUE`), with these queues
  (`jobs.ts`):
  - `turns`: a message to T3 for a task (start its chat or send to it), job id `turn-<task>-<message ts>`; a start
    passes its job id to the bridge as `requestId`, so a retried start gets the same chat.
  - `reviews`: `review` (start the lead chat, follow it to its verdict, post the review as the GitHub App) and
    `review-batch` (a flow's parent: "All N reviews done"). "Reviews at a time" is the queue's global concurrency, set
    again when the hub's setting changes. A start that fails while T3 is down retries with backoff and ends `failed`
    with its reason; the card is drawn from the job's state.
  - `outbox`: `deliver`, one item of an agent's `send.json`, job id `deliver-<task>-<item>`.
  - `handovers`: a Docket card's PR handed over by the agent (bridge `handovers`, answered with `handBack`); review
    only: a `merge` hand-over is refused (merges are the owner's, never the GitHub App's).
  - `asks`: what the hub asks (`contracts/hub-companion.ts`), job id = the hub's id.
  - `poll`: schedulers for the open PR list, the mirrors' sweep and the agent's hand-overs.
- The hub reads `companion.db` and `heartbeat.json` (`publish.ts`) and reaches `api.ts` on the agent's network:
  asks, and the jobs list with retry and dismiss (`@agentlab/queue/fastify`).

## The first start after the Python companion

Secrets, `settings.json`, the GOWA session, companion.db's rows (tasks, cases, ledger items, polls, drafts, pulls),
Telegram's `tg:*` rows (its update offset among them) and WhatsApp's `wa:*` rows are read as Python left them:
nobody signs in, pairs or links again. companion.db gets the new tables from `@agentlab/companion-store`'s baseline
(a copy kept in `<data>/.pre-ts/0000_baseline/`). Then `migrate.ts` runs each step once (a `meta` row each, a copy of
companion.db in `<data>/.pre-ts/<step>/` first, 0600):

| Step              | What it carries over                                                                                                                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ts-review-queue` | the `review_queue` row: each entry a `review` job (the open batch a flow), entries the queue had lost too; the row is removed. Its batch entries' `tries`/`retry_at` are dropped on load (the job's attempts now) |
| `ts-turns`        | a message that waited for a turn that had already ended: a `turn` job. A turn under way is followed by the pass, as in Python                                                                                     |
| `ts-outbox`       | `send.json` not yet taken and ledger items recorded but not acted on: `deliver` jobs. A `review.json` Python moved aside is never handed over again                                                               |
| `ts-hub-asks`     | `<data>/asks/*.json` the hub wrote and Python had not taken: `ask` jobs                                                                                                                                           |

`test/fixtures/python/` holds what the Python companion's own code left (its companion.db, an untaken `send.json`,
an untaken ask); `test/first-start.test.ts` starts on it.

## Ported tests

`bun test apps/companion` (queue tests need a Valkey at `AGENTLAB_TEST_QUEUE`; they are skipped without one). The
suites with other chat apps are in `test/.telegram`, `test/.whatsapp` and `test/.apps`: `test/suites.test.ts` runs each
in a `bun test --isolate` of its own with its `COMPANION_APPS`.

| Python (`companion/tests*/`) | TypeScript                                                                                                                     | Not carried over, and why                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test_asks.py`               | `asks.test.ts`                                                                                                                 | reading the hub's ask files: asks are jobs of the hub's contract now; Python's leftover files are `migrateAsks`' (tested here)                             |
| `test_audit.py`              | `audit.test.ts`                                                                                                                | an older database's columns: `@agentlab/companion-store`'s `store.test.ts`                                                                                 |
| `test_cases.py`              | `cases.test.ts`                                                                                                                |                                                                                                                                                            |
| `test_chat_slack.py`         | `chat-slack.test.ts`                                                                                                           |                                                                                                                                                            |
| `test_decisions.py`          | `decisions.test.ts`                                                                                                            |                                                                                                                                                            |
| `test_delivery.py`           | `delivery.test.ts`                                                                                                             |                                                                                                                                                            |
| `test_docket_reviews.py`     | `handovers.test.ts`                                                                                                            | the file box: hand-overs are bridge calls; "merge as the App" is now "a merge hand-over is refused"                                                        |
| `test_drafts.py`             | `drafts.test.ts`                                                                                                               | a video upload's long-timeout client: the TS Slack transport has one client                                                                                |
| `test_errands.py`            | `errands.test.ts`                                                                                                              |                                                                                                                                                            |
| `test_failures.py`           | `failures.test.ts`                                                                                                             | `guarded`'s `scrub=`: the Telegram transport scrubs its token itself (`telegram.test.ts`)                                                                  |
| `test_fsm.py`                | `fsm.test.ts`                                                                                                                  |                                                                                                                                                            |
| `test_inbox.py`              | `inbox.test.ts`                                                                                                                |                                                                                                                                                            |
| `test_launcher.py`           | `launcher.test.ts`                                                                                                             |                                                                                                                                                            |
| `test_limits.py`             | `limits.test.ts`                                                                                                               |                                                                                                                                                            |
| `test_mirror.py`             | `mirror.test.ts`                                                                                                               |                                                                                                                                                            |
| `test_policy.py`             | `packages/companion-store/src/policy.test.ts`                                                                                  |                                                                                                                                                            |
| `test_poll.py`               | `poll.test.ts`                                                                                                                 |                                                                                                                                                            |
| `test_projects.py`           | `projects.test.ts`                                                                                                             |                                                                                                                                                            |
| `test_reviews.py`            | `reviews.test.ts`, `reviews-queue.test.ts` (real Valkey: retries, slots, the batch flow, a stalled review continuing its chat) | a slow start holding up other tasks: starts are jobs; a refresh from the page publishing at once: `asks.refreshPulls` does                                 |
| `test_routing.py`            | `routing.test.ts`                                                                                                              |                                                                                                                                                            |
| `test_settings.py`           | `settings.test.ts`                                                                                                             | the settings table's rows: `packages/companion-store/src/store.test.ts`                                                                                    |
| `test_storage.py`            | `storage.test.ts`, `packages/companion-store/src/store.test.ts`                                                                | publish under threads (deadlocks, tasks added meanwhile, a change during the write): one thread here, and a publish gathers its rows with no await between |
| `test_t3_workers.py`         | `t3-workers.test.ts`                                                                                                           |                                                                                                                                                            |
| `test_team_mode.py`          | `team-mode.test.ts`                                                                                                            |                                                                                                                                                            |
| `test_telegram.py`           | `telegram.test.ts`                                                                                                             |                                                                                                                                                            |
| `test_turns.py`              | `turns.test.ts`, `turn-queue.test.ts` (real Valkey: a start while T3 is down, a re-run continuing its chat)                    |                                                                                                                                                            |
| `test_when.py`               | `when.test.ts`                                                                                                                 |                                                                                                                                                            |
| `test_wiring.py`             | `wiring.test.ts`                                                                                                               | which listeners are registered: modules register theirs at import, and the suites fail without them                                                        |
| `tests_apps/test_routing.py` | `.apps/routing.test.ts`                                                                                                        |                                                                                                                                                            |
| `tests_telegram/*`           | `.telegram/{cases,delivery,inbox,review-requests,tasks}.test.ts`                                                               |                                                                                                                                                            |
| `tests_whatsapp/*`           | `.whatsapp/{access,whatsapp}.test.ts`                                                                                          |                                                                                                                                                            |
| (new)                        | `migrate.test.ts`, `tasks-migrate.test.ts`, `first-start.test.ts`                                                              | the first start's steps, on Python-shaped rows and files and on the fixture the Python companion wrote                                                     |
| (new)                        | `text.test.ts`                                                                                                                 | lengths in characters and lines as Python's `splitlines()`, the cases a run against the Python text functions found                                        |
