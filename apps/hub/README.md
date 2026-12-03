# hub

The cluster's dashboard at `hub_domain`: a Fastify backend (`src/server.ts`, JSON API in `src/api.ts`) serving the
React app built from [`hub/web`](../../hub/README.md). Everyone with an agent uses it, scoped to their own agents and
those agents' companions; admins see everything plus the cluster screens (Services, Configs, Secrets, Notifications,
Display). See [docs/architecture.md](../../docs/architecture.md) → "Your hub". Its own queue (`push`, `asks`) carries
web pushes, Bark pings and asks to companions.

Docket is its own service: the hub forwards `/api/docket/*` to it (network `agentlab-docket`) with the gate's proof, so
the service scopes them itself; it takes Docket's `notify` calls on `:8081` (a teammate's @mention: a push and a
Needs-you row, counts only) and asks it for each viewer's Docket needs.

Uses: `@agentlab/cluster`, `@agentlab/scope` (checks proofs, scopes every route), `@agentlab/contracts` (calls agents,
companions, the host and Docket; owns `hub.ts`, what it serves the web app and Docket's `notify`), `@agentlab/t3db`,
`@agentlab/companion-store`, `@agentlab/queue`, `@agentlab/files`, `@agentlab/log`.

## How it decides who you are

The edge's second pass sets `X-Agentlab-User` after the gate checked the sign-in (and strips any client copy first).
In every signed-in mode the hub trusts that header only together with a valid `X-Agentlab-Proof`: the gate's HMAC over
User/Admin/Agent, good for two minutes (`@agentlab/scope`), checked with the gate's `session.key` at `HUB_GATE_KEY`
(default `/secrets/gate/session.key`). Without that key nobody gets in. The email becomes a viewer (admin from
`auth.admins`, owned agents by `owner`); every route and screen asks it, so someone else's agent or companion is never
sent and its routes answer 403. With `auth.mode = "none"` the hub only answers when started with `HUB_ALLOW_NONE=1`
(local testing).

Linking a WhatsApp companion to a phone is its owner's alone, never an admin's: the account linked is whom it acts
as. `POST /api/companions/<name>/whatsapp-link` (`{phone}` for a pairing code, none for a QR code) sends a
`whatsapp_link` ask, and `GET /api/companions/<name>/whatsapp` hands the owner what the companion wrote back
(`whatsapp-link.json`: the QR code as a PNG data URI, the code, or why WhatsApp refused). The hub never talks to the
companion's WhatsApp bridge. Asks reach a companion's API with the key in its secrets folder (`hub-key.txt`).

## Live updates and notifications

`/api/events` is a server-sent stream: every few seconds it names the viewer's screens that changed, and the page
refetches only those; without it (or in a hidden tab) the pages poll. The web app is installable; its service worker
only serves an offline page and shows notifications, never caching what the hub says. Web push sends one notification
per case when a decision starts waiting on its owner (who and where, never the message); each person turns it on per
device on the Notifications page. On an iPhone that works only from the Home Screen, never in a Safari tab.

## What it reads

| Env                                  | Default                                                           | What                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `HUB_CONFIG`                         | `/etc/agentlab/cluster.json`                                      | the rendered cluster (re-read when it changes)                                                                                                                                                                                                                                                               |
| `HUB_HOST_SOCKET`                    | `/host/host.sock`                                                 | the host API (`<data>/hub/host.sock`): usage, containers, events, logs, Manage jobs, schedules                                                                                                                                                                                                               |
| `HUB_DOCKET_URL`                     | `http://docket:8080`                                              | the Docket service                                                                                                                                                                                                                                                                                           |
| `RENDERED_DIR`                       | `/rendered`                                                       | `<data>/rendered` (read-only): the compose files the Configs screen shows                                                                                                                                                                                                                                    |
| `COMPANIONS_DIR`                     | `/companions`                                                     | `<data>/companions`: what each companion publishes, and the `config.db` the hub writes for it (its home and paused channels, each channel's features, its instructions, where each kind of notice goes and the routing rules, whose Try it runs the companion's own policy from `@agentlab/companion-store`) |
| `SECRETS_DIR`                        | `/secrets`                                                        | `<data>/secrets`; a companion's own in `companions/<name>/` (`@agentlab/cluster`'s secrets map says what each is)                                                                                                                                                                                            |
| `AGENTS_DIR`                         | empty                                                             | `<data>/agents`: companion logs and status in each workspace, T3 databases for pushes                                                                                                                                                                                                                        |
| `NOTIFY_DATA`                        | `/data`                                                           | the hub's own state (display settings, push settings, web push keys and subscriptions, snoozed inbox rows)                                                                                                                                                                                                   |
| `AGENTLAB_QUEUE`                     | required                                                          | the hub's queue (a unix socket)                                                                                                                                                                                                                                                                              |
| `BARK_URL`, `BARK_PUBLIC`            | empty                                                             | optional phone pushes through a Bark server; off when empty                                                                                                                                                                                                                                                  |
| `HUB_AGENT_URL`, `HUB_COMPANION_URL` | each agent's `upstream` + `:8790`; `http://companion-{name}:8792` | tests: other URL templates                                                                                                                                                                                                                                                                                   |

## Data it carried over from the Python hub

Nothing was rewritten: VAPID keys and push subscriptions (`push/`), Bark settings and history (`notify/`), snoozes
(`inbox/`), `display.json`, the secrets and each companion's `settings.json` are read and written in the Python hub's
bytes, names and modes. Each companion's `config.db` gains Drizzle's journal on the first start (`src/migrate.ts`,
recorded in `<data>/.migrations.json`), its tables unchanged and the Python file copied first to
`<companions>/<name>/.pre-ts-hub/<step>/config.db` (the companion's own `.pre-ts` is its to write).

## Tests

`bun test apps/hub` (the queue tests need a Valkey at `AGENTLAB_TEST_QUEUE`; without one they are skipped).
`test/golden.test.ts` holds the screens to what the Python hub sent (`test/fixtures/python/golden_screens.json`). `test/instance.ts` is the
throwaway hub the browser suite clicks through (`hub/test.sh instance`).
