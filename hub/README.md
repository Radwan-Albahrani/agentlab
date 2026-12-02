# hub

The cluster's dashboard at `hub_domain`: a Python backend (`hub.py`, JSON API in `routes.py`; stdlib plus SQLAlchemy
for the companions' and T3's databases, and cryptography for web push) serving a React app (`web/`, StyleX + Base UI, built with Bun). Everyone with an agent uses it, scoped to their own agents and those
agents' companions; admins see everything plus the cluster screens (Services, Configs, Secrets, Notifications,
Display). See [docs/architecture.md](../docs/architecture.md) → "Your hub".

## How it decides who you are

The edge's second pass sets `X-Agentlab-User` after the gate checked the sign-in (and strips any client copy first).
In every signed-in mode `access.py` trusts that header only together with a valid `X-Agentlab-Proof`: the gate's
HMAC over User/Admin/Agent, good for two minutes (`proof.py`, a copy of `gate/gate/proof.py`), checked with the gate's
`session.key` at `HUB_GATE_KEY` (default `/secrets/gate/session.key`). Without that key nobody gets in. `scope.py` turns
the email into a viewer (admin from `auth.admins`, owned agents by `owner`); every route and screen asks it, so
someone else's agent or companion is never sent and its routes answer 403. With `auth.mode = "none"` the hub only
answers when started with `HUB_ALLOW_NONE=1` (local testing).

Linking a WhatsApp companion to a phone is its owner's alone, never an admin's: the account linked is whom it acts
as. `POST /api/companions/<name>/whatsapp-link` (`{phone}` for a pairing code, none for a QR code) drops a
`whatsapp_link` ask, and `GET /api/companions/<name>/whatsapp` hands the owner what the companion wrote back
(`whatsapp-link.json`: the QR code as a PNG data URI, the code, or why WhatsApp refused). The hub never talks to the
companion's WhatsApp bridge.

## Live updates and notifications

`/api/events` is a server-sent stream: every few seconds it names the viewer's screens that changed
(`screens.changes`), and the page refetches only those; without it (or in a hidden tab) the pages poll. The web app is
installable (`manifest.webmanifest`); its service worker (`sw.js`) only serves an offline page and shows
notifications, never caching what the hub says. Web push (`notify/webpush.py`) sends one notification per case when a
decision starts waiting on its owner (who and where, never the message); each person turns it on per device on the
Notifications page. On an iPhone that works only from the Home Screen, never in a Safari tab.

## What it reads

| Env | Default | What |
|---|---|---|
| `HUB_CONFIG` | `/etc/agentlab/cluster.json` | the rendered cluster (re-read when it changes) |
| `WATCH_DIR` | `/watch` | the host watcher's folder (`<data>/hub/watch`): usage, containers, events, `requests/` |
| `RENDERED_DIR` | `/rendered` | `<data>/rendered` (read-only): the compose files the Configs screen shows |
| `COMPANIONS_DIR` | `/companions` | `<data>/companions`: what each companion publishes, and the `config.db` the hub writes for it (its home and paused channels, each channel's features, its instructions (the Instructions tab), where each kind of notice goes and the routing rules: the Routing tab, whose Try it runs `policy.py`, a copy of `companion/policy.py`, so it decides as the bot does) |
| `SECRETS_DIR` | `/secrets` | `<data>/secrets`; a companion's own in `companions/<name>/` (`secrets-map.json` says what each is) |
| `AGENTS_DIR` | `/agents` | `<data>/agents`: companion logs and status in each workspace, T3 databases for pushes |
| `NOTIFY_DATA` | `/data` | the hub's own state (display settings, push settings, web push keys and subscriptions, snoozed inbox rows) |
| `BARK_URL`, `BARK_PUBLIC` | empty | optional phone pushes through a Bark server; off when empty |
| `HUB_AGENT_URL` | empty | tests only: a `{id}` URL template instead of each agent's `upstream` + `:8790` |

## Develop and test

Everything runs in pinned containers; only Docker is needed.

```
hub/test.sh check            backend ruff, mypy, unit tests; web types, lint, format, unit tests, build (FIX=1 autofixes)
hub/test.sh build [tag]      build agentlab/hub:<tag> (default: test)
hub/test.sh instance start   a throwaway hub on 127.0.0.1:7189 over example data (tests/fixtures.py) and fake agents
hub/test.sh e2e [url] [args] Playwright click-through, a worker per hub (url: comma-separated; SHOTS=<dir> saves
                             screenshots; extra args go to playwright)
hub/test.sh browser          build, start 6 throwaway hubs (HUBS=<n>) in a free slot, e2e, stop them: runs side by
                             side with other checks, each with its own image, ports and data
hub/test.sh all              check, then browser
```

The web app's tooling is native: `bun check` type-checks (TypeScript 7 semantics, every core), `oxlint --type-aware`
lints (`.oxlintrc.json`: the typescript-eslint strict and stylistic type-checked rules, React and the React Compiler
rules, jsx-a11y, StyleX through its plugin; type information from TypeScript 7 via `oxlint-tsgolint`), and `bun fmt`
formats (`bunfig.toml`). `bun run verify` runs all three. The npm scripts avoid the names `check` and `fmt`: a script
named like a Bun command would shadow Bun's own.

For the web app alone: `hub/test.sh instance start`, then `cd web && bun install && bun run dev` (it proxies `/api` to
the throwaway hub, or to `HUB_URL`).
