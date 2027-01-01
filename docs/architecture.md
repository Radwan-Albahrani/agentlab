# Architecture

agentlab turns one Linux server into a private cluster of AI coding agents: every person gets their own agent
workspace (T3 chats, Claude Code / Codex with their own accounts, a browser, Docker, a terminal, files, an Android
emulator), signs in through the cluster's access mode, and can reach only their own workspace. The admin can reach everything. One config file describes the
cluster; `agentctl` makes the server match it.

This page is the contract every part of the repo follows. Change it first, then the code.

## The pieces

```
           person's browser
                 │  https://agents.example.com
                 ▼
   sign-in: Cloudflare Access │ tailscale serve │ NetBird peer │ tinyauth
                 │
                 ▼  cloudflared / tailscale serve (host) ──► 127.0.0.1:8088
                    (NetBird: the edge itself, on the machine's NetBird address)
   ┌──────────────────────── server ─────────────────────────────────────┐
   │  edge (Traefik) pass 1 ─► gate /verify (who you are, which agent)   │
   │  edge pass 2 (127.0.0.1:8089) routes on the gate's answer           │
   │        │                                                             │
   │        ├─► agent-adam:3773 (T3)     ┐ network agentlab-adam          │
   │        ├─► agent-sara:3773          ┐ network agentlab-sara          │
   │        └─► hub:8080 (admin)         ┐ network agentlab-edge          │
   │  host services: throttle broker, watcher (janitor, backups, queue),  │
   │                 storage (shared or per person), agentlab.slice cap  │
   └──────────────────────────────────────────────────────────────────────┘
```

Every service is TypeScript on Bun, in one workspace: `apps/` are the programs, `packages/` the code more than one of
them runs (see [packages/README.md](../packages/README.md)). The backend is one app, `apps/backend`: its code is in
features, and each deploy target below (hub, Docket, accounts, companion, channels, gate, host and the agent's
commands) is an entry file, `apps/backend/src/entry/<target>.ts`, that runs only what that target serves.

| Part        | Folder                                              | What it is                                                                                                                                                                                                                                                                              |
| ----------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentctl`  | `apps/agentctl/`, `cli/agentctl`                    | The CLI. Reads `cluster.toml`, installs host prerequisites, renders everything into `<data>/rendered/`, deploys (Coolify or plain Compose), manages agents, Cloudflare and backups. `cli/agentctl` is its launcher: it installs Bun and runs agentctl from a release (below).           |
| agent image | `image/`, `entry/accounts.ts`, `entry/agent-tools/` | One image for every agent: T3, Claude Code, Codex, gh, Chrome + noVNC, ttyd terminal, its own Docker on demand, Android emulator on demand, the Accounts app (`entry/accounts.ts`), the agent's commands and its worker (`entry/agent-tools/`), its own queue, throttle shims.          |
| gate        | `entry/gate.ts`                                     | Traefik forwardAuth service: who the person is (per access mode), which agent they get, onboarding redirects. Also serves the `/_agentlab/` menu and picker.                                                                                                                            |
| hub         | `entry/hub.ts`, `apps/web/`                         | Dashboard (Fastify backend + React web), scoped per person; admins also get the cluster screens.                                                                                                                                                                                        |
| Docket      | `entry/docket.ts`                                   | The cluster's issue tracker: team and private boards, Docket's MCP tools, Linear sync.                                                                                                                                                                                                  |
| companion   | `entry/companion.ts`                                | Companion template (a Slack, Telegram or Discord bot, or a linked device of the owner's WhatsApp) + base image; each companion runs its agent's own checkout.                                                                                                                           |
| host        | `entry/host.ts`, `host/`                            | Host-side services (throttle broker, watcher with the host's queue, schedules and API) and the host's systemd units and install steps.                                                                                                                                                  |
| skill       | `skills/agentlab/`                                  | Instructions for an AI agent that installs and operates a cluster over SSH.                                                                                                                                                                                                             |
| local       | `apps/local/`                                       | `agentlab-local`, run on a person's own computer, not the cluster: an MCP server for their files (or terminal) behind a token, reached through a Cloudflare quick tunnel and the hub's relay, running in the background. The hub's "Connect your computer" sheet gives its one command. |

**Queues.** Background work is a BullMQ job in its stack's own Valkey (`@agentlab/platform/queue`): the host's
(`agentlab-queue.service`), the hub's, Docket's, each agent's (supervisord's `queue`) and each companion's. A queue
never crosses an isolation boundary: each one is reached only over a unix socket in its stack's own folder.

Every stack serves the same job controls (core's `jobs`, `packages/platform/src/queue` control.ts): cancel (a waiting or
delayed job is removed, a running one aborted through its handler's signal: a review, turn, Docket tick or mention
stops its T3 chat, a host chore its process, an agentctl run its unit), pause and resume (a job, a queue, a
schedule), run now, retry and dismiss, alone or in bulk. A cancel is recorded (`x:cancelled`, 7 days) so nothing adds
the job again: not the Accounts resumer's scan, not a schedule. Every action is recorded on the job and its queue
(`x:audit`, the last 50, 30 days) with who and when; that list is the only write beyond BullMQ's own. A job out of
usage waits on one policy (`waitOutUsageLimit`: delayed until the reset, its why "the usage limit"). The hub's Jobs page
lists every job a person may see (theirs whole; an admin others' status only, never a title, reason or log) and sends
each control to the stack that owns the job in their name; a companion's owner does the same from any chat with plain
words read by code (`jobs`, `cancel 2`, `cancel all reviews` then `yes`), which works when the agent is out of usage.

While the machine's internet is down nothing fails, it waits (`packages/platform/src/io/online.ts`: a network error
while none of a few known hosts answers). A job that fails for that goes back in line without spending a try, looks again
about every 30 s, says "no internet" as its wait, and fails as usual only after 24 h; a periodic run whose next is within
15 minutes just ends, leaving nothing. A channel neither counts retries nor grows its backoff meanwhile and connects
again within seconds of the return; Home shows one line, "No internet", instead of each companion being down; a held-up
push whose case no longer waits is dropped.

Usage windows (opt-in, per agent, the Models page): a subscription's rolling window starts on its first request, so with
`usage_keepalive` on each provider T3 lists and that is signed in gets one `usage-ping` job on the agent's queue
(`features/keepalive`), one per instance under its id so a redeploy adds none. A provider served by the account pool gets
one per account the owner hasn't paused: each ping goes to the pool's address for that account (`/tc-acct/<its id>`), as
one through the pool's own address only reaches the account in use. An account whose window already runs isn't pinged,
nor one whose week is used up; it is looked at again when that ends, at the latest a window later. TeamClaude's own
warmer stays off: it knows no used-up week, skips Codex, and its `claude` reads the pool's address from the owner's
settings, so every ping would land on the account in use. The job asks the provider's quick tier
(`T3Client.providers`, Token efficiency mode counted as on) for one word through the headless call, no tools and no
saved session, so nothing reaches a T3 chat list, then delays itself to just after the reset the account pool's usage
data names, else a window later (a provider's window and sign-in are a row of data in `plan.ts`, 5 h when unlisted). A
failed ping is recorded and retried after a backoff doubling to an hour; turning the switch off removes the jobs.

Recovery is BullMQ's and Valkey's: every queue's Valkey keeps an append-only file synced each second
(`--appendonly yes --appendfsync everysec`), so a crash loses at most a second of queue changes; a worker that dies
mid-job leaves it active until stalled-job recovery hands it to the next worker (a planned stop releases its jobs at
once). After a crash nothing is to be done by hand: start the stack and its jobs carry on. A job stuck anyway is
cancelled or retried from the Jobs page; a queue's whole state is its `<data>/queues/<stack>/` folder.

A restart is never a failure of a job whose work runs elsewhere. BullMQ fails a job that stalled more than twice (about a
minute after the restart that left it so), and a handler that declares `resume` (`handle(def, run, resume)`) says from
the job's data what is left of it: `continues` (a T3 chat is started and the agent runs it; the job only waits for it, as
a review's does until the review ends) goes back in line the moment BullMQ fails it, however often its worker went away,
and its next run follows the same chat (one that already ended completes without posting again); `again` starts over from
its checkpoints, as many times as it has attempts; `lost` (its chat is no longer known) stays failed. The same decision
runs on start for the jobs failed before it (`recoverStalled`, within two days). The reviews' jobs, the cases' errand and
vacation-reply starts and the turn jobs declare it.

## Access modes

How people reach the cluster and prove who they are is pluggable (`[auth]` in `cluster.toml`). Everything behind
the edge is the same in every mode.

| `auth.mode`         | Sign-in                                                                               | Ingress (`auth.ingress`, default)                                                  | Identity the gate trusts                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `cloudflare-access` | Cloudflare Access (any Zero Trust login method; one-time PIN by email needs no setup) | `cloudflared` tunnel → `127.0.0.1:8088`                                            | `Cf-Access-Jwt-Assertion`, verified (RS256, `aud`, `iss`, expiry); private HTTPS: the gate's own OIDC sign-in through Access |
| `tailscale`         | being on the tailnet                                                                  | `tailscale serve` → `127.0.0.1:8088`                                               | `Tailscale-User-Login`, set by `tailscale serve`                                                                             |
| `netbird`           | being a peer on the NetBird network (the peer's user is the person)                   | the edge's own ports on this machine's NetBird address (plain http over WireGuard) | the connection's source address, mapped peer → NetBird user → person by the management API (below)                           |
| `tinyauth`          | tinyauth (Google OAuth etc.), runs in the core stack                                  | `public` (edge on :80/:443, Let's Encrypt) or `cloudflared` (tunnel, no Access)    | `Remote-Email`, set by tinyauth's forwardAuth response                                                                       |
| `none`              | nobody: local testing only (gate needs `GATE_ALLOW_NONE=1`)                           | loopback                                                                           | everyone is admin                                                                                                            |

Allowed people are always the agent owners plus `auth.admins`, plus (cloudflare-access, tinyauth) everyone in `auth.allow_domains` (they sign in but get an agent only if they own one); `agentctl apply` pushes that list to the sign-in
system where it can (Cloudflare Access policy, tinyauth whitelist; for Tailscale the tailnet ACL is the admin's job
and `doctor` explains it; for NetBird the access policy is, and `doctor` warns when one is too wide).

**NetBird.** `auth.mode = "netbird"` is for several people on one [NetBird](https://netbird.io) network (cloud or
self-hosted). NetBird puts no identity in a request (its reverse proxy's `X-NetBird-User` header exists only for
services behind NetBird's own proxy), so the gate finds the person the way `tailscale whois` does: the connection's
source address is a peer's NetBird address, the peer has an owner, and the owner is a NetBird user with an email.

- _Ingress._ The edge's entrypoints are published on this machine's NetBird address itself (`[auth.netbird] address`):
  `domain` on `[auth.netbird] port` (default 80), the hub on `[auth] hub_port`, the T3 desktop frontend on
  `t3_frontend_https_port`. It is plain http: there are no certificates on a NetBird name, and WireGuard encrypts and
  authenticates the tunnel end to end (cookies are not `Secure` in this mode). An nftables rule in the `agentlab`
  table drops new connections to those ports that don't arrive on the NetBird interface (`[auth.netbird] interface`,
  default `wt0`; `""` on WSL, where NetBird for Windows has none here) or from the cluster's own networks, and the
  edge's forwardAuth does not trust a client's `X-Forwarded-*` (`trustForwardHeader: false`), so the last
  `X-Forwarded-For` entry, written by the edge, is the peer's address. Nothing is published on a public address.
- _Lookup._ The gate reads `GET /api/peers` and `GET /api/users` of the management API (`[auth.netbird]
management_url`, default `https://api.netbird.io`; self-hosted: `https://<management-domain>`, a trailing `/api` is
  dropped when the config loads) with
  `Authorization: Token <token>`. The directory is cached for **30 s** (so a removed user or device loses access
  within that); an address it doesn't know is looked up again at most every **5 s**, so a device just added works
  within seconds; after a failed read the next waits 2 s. When the API can't be read and nothing fresh is cached,
  the request is **refused** (503 page), never allowed.
- _One person per user, not per device._ A user with several devices is one person: every peer of a user resolves to
  the same person with no per-device pairing or approval, so T3 apps pair at the one name like on a tailnet.
  Mapping: the user id pinned in `[auth.netbird.users]` (`"email" = "<NetBird user id>"`) wins, otherwise the
  user's email (case-insensitive) must be an owner or admin. A pin survives an email change; an email pinned to
  another user is refused (`email-pinned`) so nobody can take a pinned person's place by registering their email.
  Hub → Manage shows which NetBird user each listed person is pinned to; `agentctl doctor` prints the exact line to
  pin the rest.
- _Who may use it._ The people in the config (owners and `auth.admins`). Optionally `[auth.netbird] users_group`:
  peers in that NetBird group may sign in as themselves without an agent (picker only, no hub unless admin).
  `admins_group`: peers in that group are admins, beside `auth.admins` (admins see status only, as always). A NetBird
  user with no place here gets a "not set up on this agentlab, ask your admin" page (403). NetBird groups hold
  peers, not users, so both are checked on the requesting peer. The group-admin flag is covered by the gate's proof
  (`X-Agentlab-Admin`), which `identify()` honours.
- _Refused outright._ An address that is no peer, a peer with no user (a setup-key peer), a service user, a blocked,
  not-approved or only-invited user, a peer whose login expired, a user with no email, a user gone from the account.
- _Token._ `agentctl secret set netbird-token` writes `<data>/secrets/netbird-token`; `agentctl apply` gives the gate
  its own copy (`<data>/secrets/gate/netbird-token`, readable by the gate's uid, read through `GATE_SECRETS`). It is
  never in `cluster.toml` or logged. Use a **service user with the Auditor role** (read-only, broadest read, and
  not tied to a person who may leave); personal access tokens work but carry their creator's permissions and expire
  after 1–365 days.
- _Policy._ Peers are reached only as far as NetBird's access policies allow. `agentctl doctor` warns about an
  enabled policy that reaches this machine from the group `All` or on every port (NetBird's default policy does),
  and says to allow only the users group to this machine's group on TCP `[auth.netbird] port` and `hub_port`.

**Cloudflare networks.** `[auth.cloudflare] network = "private"` (the default) publishes nothing: the tunnel carries
the cluster's names as private hostname routes (`/zerotrust/routes/hostname`, comment `agentlab-<name>`), so only
devices on the organization's Cloudflare One (WARP) client reach them, through Gateway. cloudflared runs as a
container in the core stack (not on the host), on the edge network only: `extra_hosts` points each name at the edge's
fixed address (`10.207.0.2`) and it connects on port 80, where the edge's ingress listens inside the container, so no
host port is taken (Coolify's proxy may hold 80). It reads its token from a copy only its uid can read, never from
the compose file. The Access application has private destinations (`port_range` 80) and
`allow_authenticate_via_warp`, so the client session signs people in (the T3 apps included) and Access hands the
origin the same `Cf-Access-Jwt-Assertion` it does for public apps: plain HTTP inside the client's tunnel is what lets
it do that without Gateway TLS decryption. agentlab's own public DNS records and the pair-host Bypass app are removed;
`pair_domain` is refused unless `https` is on. `network = "public"` is the public-hostname setup, and
`require_warp = true` adds a `device_posture` require rule (the account's Gateway posture check) to the people policy
there.

With `[hub] t3_frontend_warp = true` (and `https = true`), the private network also serves the T3 desktop's frontend and
the hub on two private addresses (`10.207.0.2` and `10.207.253.2`, plain http on port 80 inside the client's tunnel):
setup adds a tunnel IP route for each (comment `agentlab-<name>`), an Access destination (`cidr`, port 80), both in
Gateway's allow rule, and both in Include-mode device profiles; the table under "The T3 desktop frontend" has the details.

Re-authentication through the client (private or `require_warp`): setup adds only the team domain
(`<team>.cloudflareaccess.com`, or the organization's `auth_domain`) to every Include-mode device profile's split
tunnel, described `agentlab: client re-authentication`, and never changes how the company's other sign-ins are routed.
`[auth.cloudflare] tunnel_idp = true` adds the login provider's host too (e.g. `accounts.google.com`), which sends every
sign-in with that provider on enrolled devices through WARP; setup records the hosts it added in
`<data>/state/cloudflare-idp.json` and never adds back one a person removed (`agentctl cloudflare setup --readd-idp`
does). With `tunnel_idp` off, setup removes the IdP entries it added itself and keeps everyone else's; `doctor` warns
about a general sign-in host (Google, Microsoft, GitHub, Okta) left in an Include list.

**Private over HTTPS** (`[auth.cloudflare] https = true`, written by setup for new installs). Gateway TLS decryption
stays off, so no Cloudflare root certificate goes on devices; Access still allows or refuses each connection to the
private names by identity, but can't add `Cf-Access-Jwt-Assertion` to an encrypted request. Instead:

- the edge listens on container port 443 too (`websecure`, no host port) with a Let's Encrypt certificate by DNS-01
  (Traefik's `cloudflare` provider, `CF_DNS_API_TOKEN_FILE` pointing at the token mounted read-only; one
  `*.<parent>` wildcard per parent name, so the CT log shows no agent names);
- `cloudflare setup` creates `agentlab-<name> sign-in`, an Access for SaaS OIDC application (same people policy,
  redirect URIs `https://<name>/_agentlab/oidc/callback`, PKCE, client session sign-in) and saves its client id and
  secret (the secret is only returned on create; a lost one means a new application) to `<data>/secrets/gate/`, a
  folder only the gate's uid reads; `apply` adds a random session key there;
- the gate, for requests that arrived over HTTPS, is an OIDC relying party inside `/verify`: no session → 302 to
  Access's authorization endpoint (state, nonce and PKCE verifier sealed in a short-lived `__Host-` cookie) for a
  page load, 401 for anything else; the callback checks state, exchanges the code, verifies the ID token (RS256 with
  the application's JWKS, `iss`, `aud`, `exp`, `nonce`, `email`) and sets `__Host-agentlab_session` (Fernet:
  encrypted and signed, bound to the host, 12 hours, HttpOnly, Secure, SameSite=Lax); signing out clears it and the
  gate refuses that cookie from then on (a list of hashes kept in memory until each would have expired, so a gate
  restart forgets it); MFA, lockout and idle timeouts are Access's;
- the gate adds `X-Agentlab-Proof` (HMAC over its answer, two minutes) as in every signed-in mode (below);
- every agent gets a private name from `pair_domain` (`<id>-t3.<zone>`): routed over the tunnel, an alias on the edge,
  served on 443 straight to its T3 (T3's pairing protects it, no gate), and covered by the Access application.
  Make before break: the Access application keeps port 80 only until the edge serves a trusted certificate (checked
  from the host at `10.207.0.2:443` with SNI); then `apply` (`finish_https`) adds 443 for every name and writes
  `<data>/secrets/gate/https-live`, after which the gate answers plain HTTP with a 308 to HTTPS. Before that, plain
  HTTP keeps the Access JWT path. Port 80 stays in the Access application so even the redirect is only for your people.

**Phone pushes on a private network.** With `[hub] bark_port` and `network = "private"`, the Bark server gets a
private name too, `[hub] bark_hostname` (default `bark.<zone>`): a hostname route, an edge alias and an `extra_hosts`
entry like the other names, and an edge router straight to the Bark container (`http://bark:8080`, alias `bark` on
`agentlab-edge`) with no gate and outside the Access application, because the Bark iOS app can't sign in. Being on
the client is the gate (Gateway's allow rule for agentlab's people covers the edge's address) and a device key is the
secret. With `https` it is served on 443 with the same `*.<parent>` certificate, otherwise on plain HTTP. The
container's port is bound to loopback only; the hub reaches it as `http://bark:8080` and hands phones `bark_public`,
which defaults to `https://<bark_hostname>` (`http://` without `https`). The name is never a public hostname, so a
phone needs the Cloudflare One client connected to link Bark (the app registers through the tunnel); pushes
themselves go Bark → Apple → phone and arrive without it. `doctor` warns when `bark_public` is not a routed name.

**Published ports (one person).** With `auth.mode` `tailscale`, `netbird` or `none` and a single owner, `[agents.publish]` and
`[hub] publish` put the tools on host ports, reached over the person's own network (tailnet, NetBird network or LAN).
When the hub and every agent's T3 are published, agentlab doesn't use `tailscale serve` or tailnet HTTPS at all and
never touches Tailscale's settings (unless `[hub] t3_frontend_https_port` or `[auth.tailscale] https` is set, below); links (pairing, Open T3, Files, the browser view) are built as
`http://<the host the page was opened on>:<port>`.

**Tailnet HTTPS for published ports.** `[auth.tailscale] https = true` (off by default; needs `auth.mode = "tailscale"`,
the hub and every agent's T3 published, and `domain` the machine's full `*.ts.net` name) gives every published port an
HTTPS address as well, through `tailscale serve`, tailnet only, never Funnel. The http ports stay as they are, unless
plain http is turned off (below).

- **Ports.** The hub gets `[auth] hub_port`, the T3 desktop's frontend `[hub] t3_frontend_https_port` (default 8444),
  every other published port (agents' tools, the host agent's T3) itself plus `https_offset` (default 1000). Clashes
  are refused when the config is read.
- **Who sets it up.** `apply` (`apps/agentctl/src/features/network/tailnet.service.ts`), after it has loaded the
  firewall: relays, then `tailscale serve --bg --https=<port> http://127.0.0.1:<published port>` (on WSL the Windows
  `tailscale.exe`). The install step only sees to Tailscale and its certificates. A port that already answers something
  else (another app, a Funnel, a path or TCP forward) is never touched: apply names it and that port stays http only.
  What agentlab added is recorded in `<data>/state/tailnet-https.json`; turning the switch off removes those mappings
  and relays and nothing else.
- **Relays.** `tailscale serve` proxies to loopback (Windows' Tailscale can't reach the machine's own tailnet address
  from WSL). A port that listens on one non-loopback address (the host agent's T3 on the tailnet address) gets a
  `systemd-socket-proxyd` socket on `127.0.0.1:<the same port>` (`agentlab-https-<port>.socket`/`.service`).
- **Links.** `cluster.json`'s `https_served` lists what is served now, and only that is linked: a page opened on the
  full or short tailnet name gets `https://<domain>:…` links (pairing and QR, Open T3, Files, the browser view, the
  terminal, the hub's and the host agent's addresses), a page opened on another address keeps http ones. Notices carry
  the hub's HTTPS address. "Open T3" from the short name passes through the HTTPS hub first, with a 30 second pass only
  the hub can make, because T3's cookie belongs to the name it is set on. The published listener sends no
  `Strict-Transport-Security`: it would cover the whole name and take the http ports with it.
- **Containers.** The host agent's HTTPS port is closed to every container bridge, on the way in and toward the
  tailnet's addresses; it is served only once the loaded firewall says so. Agents' containers are refused every one of
  these HTTPS ports on the tailnet's addresses.
- **Plain http off.** `[auth.tailscale] http` (default `true`; `false` needs `https = true`) turns the http addresses
  off, and `tailscale_http` on an `[[agents]]` entry or `[host_agent]` overrides it for one. The hub's Manage agents page
  (admins only) queues `agentctl http set`, a job like any other. Off means the port listens on loopback, where
  `tailscale serve` leads with no relay. The hub and the T3 desktop's frontend follow the everyone value, an agent's
  ports its own, the host agent's T3 its own; an explicit `[host_agent] address` wins over the switch. Links to such a
  port are HTTPS whichever address the page was opened on. The firewall's rules don't change with the switch.
- **Never locked out.** Turning http off is refused unless every affected port is in `https_served`. A port HTTPS later
  stops serving (another app took it, certificates are off) keeps plain http until an `apply` serves it again: a way in
  on the person's own network is better than none. `doctor` says which, and names a port reachable on neither until
  that `apply`. A Tailscale that is stopped or not answering changes nothing.

**The T3 desktop frontend.** `[hub] t3_frontend_port` (default 7193; `0` turns it off) runs a small Bun server,
`t3-frontend` (`apps/backend/src/entry/t3-frontend.ts`, the hub image running from the release), reached the way the
hub is and never less protected than it (`t3FrontendAccess`, `packages/platform/src/cluster/schema.ts`, the one place that
decides; the card, the edge, the install step and doctor all ask it). The T3 desktop app accepts a frontend address only
when its **hostname** is private (`*.ts.net`, `.local`, `.lan`, `.localhost`, `home.arpa`, a dotless name, or a private IP
literal: 0/8, 10/8, 127/8, 100.64/10, 172.16/12, 192.168/16, 169.254/16, 198.18/15, `fc00::/7`, `fe80::/10`) and fetches
from its main process with no cookies and no custom headers, so a public name (`agents.example.com`, a `*.netbird.cloud`
name) is refused even when only a private network reaches it, and the modes that have no private name are given an IP
literal:

| Access method                                | Frontend                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tailscale ingress (`tailscale serve`, edge)  | `https://<domain>:<t3_frontend_https_port>` (default 8444): `tailscale serve` → edge entrypoint `t3ingress` (`127.0.0.1:8091`) → the gate, site `hub`, as the hub → `t3-frontend`. The desktop's fetches carry the tailnet identity `tailscale serve` adds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| NetBird ingress (edge)                       | `http://<auth.netbird.address>:<t3_frontend_https_port>` (default 8444), the machine's NetBird **IP**, never its name (the desktop refuses a `*.netbird.cloud` name but takes a private IP literal): the edge's `t3ingress` entrypoint (`127.0.0.1:8091` inside, published on that address) → the gate, site `hub`, as the hub (the peer's address names the person) → `t3-frontend`. Plain http: the tunnel encrypts it. With no `address`, or one that is not a private IPv4 literal, there is no route and the card says to set it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Cloudflare Access, private network (WARP)    | `http://10.207.0.2` (the edge's own address, port 80; opt-in: `[hub] t3_frontend_warp = true`, with `[auth.cloudflare] https = true`), and the hub's frames load `http://10.207.253.2` (`/agentlab.json`'s `hub`): both arrive on the edge's `ingress` entrypoint (port 80, inside the container, no host port) and are told apart by their Host header: `Host(`10.207.0.2`)` → the gate, site `hub`, as the hub → `t3-frontend`, and `Host(`10.207.253.2`)` → the gate, site `hub` → the hub. Plain http on port 80 on purpose: the Cloudflare One client encrypts it, and port 80 is the one port where Access hands the origin `Cf-Access-Jwt-Assertion` on every request, with no cookie and no browser sign-in, without Gateway TLS decryption (on 443 it needs decryption; on any other port it adds nothing). The gate verifies that token (signature against the team's keys, `iss`, `aud`, `exp`, `nbf`) on these two addresses only, takes the person from its email alone (never the Access cookie or `Cf-Access-Authenticated-User-Email`), never redirects them, and serves only the hub's site on them (never an agent's tools). The hub has an address of its own because the frontend and the hub both own `/` and `/assets`, the overlay's frames can't sign in with the HTTPS sign-in's SameSite=Lax cookie (a cross-site frame never sends it), and the desktop's system resolver often can't resolve a private name; the address is the edge's second fixed one on `agentlab-edge-hub` (`10.207.253.0/24`, only the edge and cloudflared join it, inside the range agents may never connect to), so cloudflared reaches it on port 80. `agentctl cloudflare setup` adds what it needs, each marked as agentlab's and each printed: tunnel IP routes `10.207.0.2/32` and `10.207.253.2/32`, an Access destination (`cidr`, port 80) for each, both addresses in Gateway's allow rule, and in Include-mode device profiles both addresses described `agentlab: T3 desktop frontend` (removed again when the route goes); it also removes an earlier route's destination for the address on `t3_frontend_https_port` and its Gateway port. Exclude-mode profiles are never edited: `doctor` says when one excludes an address (Cloudflare's default Exclude list has `10.0.0.0/8`). A config that only sets `t3_frontend_https_port` on a private network keeps the route, and `doctor` says to set `t3_frontend_warp` instead. Without private HTTPS there is no route: the card says to use Tailscale, NetBird or published ports. |
| Published ports (`[hub] publish`)            | `http://<domain>:<t3_frontend_port>`, the hub's own exposure (tailnet or LAN, no gate). With `t3_frontend_https_port` set, agentctl's install step also runs `tailscale serve` (tailnet only) for it and for the hub on `hub_port`: `https://<domain>:<t3_frontend_https_port>`. Without it the desktop reaches the hub over plain http too (its page is `t3code://app`, not an `https:` origin, so the renderer may load http on the tailnet).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Cloudflare Access (public network), tinyauth | Not served: those names are public hosts behind a cookie sign-in. The card says why and to use Tailscale, NetBird, Cloudflare's private network (WARP) or published ports. No route is made.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `none` without published ports               | Not served; the card says to publish the hub.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Nothing is ever exposed with Funnel or a public tunnel name, and no mode opens a route with less in front of it than the hub's
(tests/platform: every mode). The server speaks the desktop's frontend protocol (the watch at `/@t3code/desktop-frontend`,
which is exempt from Bun's idle timer because it is silent between heartbeats; plain requests time out after 30 s of
silence; a signed answer for every request,
the ML-DSA-44 key at `<data>/secrets/t3-frontend/key.pem`, mode 0600, made on first start and never rewritten) and
serves the current build of `apps/t3-frontend` (T3's own web app plus agentlab's pages), 404 for `/api`, `/oauth`,
`/.well-known`, `/ws` and `/mcp`, and `/agentlab.json` (`{hub, version}`; `hub` is the full address people reach the hub on, `t3FrontendHub(c)`: `http://<domain>:<publish>` on a published port, `https://…` otherwise, and the hub's private address `http://10.207.253.2` on Cloudflare's private network). Builds live in `<data>/t3-frontend`
(`builds/<id>/`, the `current` link, `state.json`, the build script's `cache/`). The `t3-frontend` job of the host's
`host-chores` queue makes one when no build exists or the T3 version agents run (or `[hub] t3_frontend_version`) or
the agentlab release changed: `bun apps/t3-frontend/build.ts --tag v<version> --out <partial> --cache <cache>` in the
release, one build at a time, kept apart until whole, switched to with one rename, the last good build kept. The
hub's _System → Use in T3 desktop_ card (a row on Needs you opens it) shows the address and the key's fingerprint, each with Copy, with the three steps,
the build and a Rebuild button (admins). The hub page loads in the frame as `?embed=t3`: chrome hidden, framed by
`t3code://app` alone (`frame-ancestors`; `X-Frame-Options: DENY` everywhere else; every hub answer also carries
`Referrer-Policy: strict-origin-when-cross-origin`, and `Strict-Transport-Security` (six months, no subdomains) only
when the edge says the browser came in over https), talking to it with `postMessage`
(`packages/core/src/t3-frontend.ts`). The overlay's own reads of the hub (the Needs-you count, a chat's issue) never cross
origins from `t3code://app` (Chromium's Private Network Access blocks that to a tailnet address): the frontend server
answers `GET /agentlab/nav` and `GET /agentlab/thread?thread=…` itself, signed and `no-store`, by asking the hub
(`/api/nav`, `/api/t3/thread`) and returning its status and body as they are (a hub that cannot answer is a signed 502 or
504). It asks on the footing the caller has at the hub, never a wider one: behind the edge, on `http://hub:8080` with the
gate's identity headers of the request passed on (the hub checks the gate's proof); on a published port, on the hub's
published listener (`10.207.254.2:8082`, the one network the frontend joins for it) with no identity passed on, so the
caller is the port's one person exactly as on the hub's own published port (`T3_FRONTEND_HUB`,
`T3_FRONTEND_HUB_IDENTITY`, set by the render; without them the routes are 404). The hub still answers a CORS read of
`/api/overview`, `/api/nav` and `/api/t3/thread` for `t3code://app` (GET only, no credentials, the same sign-in rules) and
a preflight that asks for Private Network Access gets `Access-Control-Allow-Private-Network: true`.

## Host agent

`[host_agent] enabled = true` (opt-in; auth.mode `tailscale`, `netbird` or `none`) adds one more agent for the admins that
runs as root on the host itself, outside the containers, so it can work on the cluster and the machine. `apply`
(`apps/agentctl/src/features/host-agent/utils/hostagent.ts`) installs Claude Code, Codex, T3, TeamClaude and mcp-remote with the vendors' installers
into its own HOME, `<data>/hostagent/home` (root-only), and runs the agent image's own processes under a supervisord
of its own, started by the systemd unit `agentlab-host-agent.service` (enabled, so it is back after every reboot
without a login):

- `t3`: T3 on `[host_agent] address:port` (the published ports' address unless set; e.g. the tailnet address);
- `accounts`: the image's Accounts app (`apps/backend/src/entry/accounts.ts`, run from the current release) on `10.207.0.1:8790`, the
  host's side of `agentlab-edge`, where the hub reaches it;
- `pool`: its own TeamClaude on the host's `127.0.0.1:3456`, started by the Accounts app once it holds an account.

`cluster.json` carries it as `host_agent` (id `host`, owned by the first admin), and the hub lists it next to the
agents, so only admins see it, with the same Sign-ins page (Claude, Codex, the pool, GitHub, connectors) and pairing
as an agent. `t3_connect` (`false` or `"publish"`) is its T3 Connect value (above, "The host agent"). Its sign-ins live
only in its own HOME: never in a container, never through a container's pool. Nothing
it runs or loads comes from a path a container can write (its tools, settings and workspace are under
`<data>/hostagent`; the Accounts app runs from agentlab's release folder, root's alone). The firewall keeps containers off its ports:
the Accounts port takes only the edge network, T3's port no container bridge at all (agents are refused any
connection to the host anyway). Turning it off removes the unit; its folder stays.

It shares the agents' memory pool: the unit runs in `agentlab.slice` with `CPUWeight=[host_agent] cpu_weight` (50
unless set; an agent's is 100), and `<data>/hostagent/bin/docker`, ahead of `/usr/bin` on its PATH, adds
`--cgroup-parent=agentlab.slice` to every `docker run` and `docker create` it makes, so the containers its checks
start count against the pool too (image builds run in Docker's BuildKit, outside it). A running unit moves into the
slice only on a stop and a start, which `apply` does when it finds it outside (after agentctl exits when run from the
host agent itself). The hand-made `agentlab-host-agent.service.d/10-agents-pool.conf` that did this first is removed.

Its setup comes from `[host_agent]` alone, so any admin gets the same end state (`agentctl host-agent setup`, also
part of `apply`; `--dry-run` prints each change with a diff of every file and writes nothing; `--root DIR` writes a
fresh setup under DIR and starts nothing, to inspect):

- T3's defaults for new chats in its `~/.t3/userdata/settings.json`: `model` (`defaultModelSelection`),
  `runtime_mode` (`auto` unless set lower; `full-access` is refused, and found in T3 it is put back), `thread_mode`
  (`local`: chats run in the project folder; `worktree`). Merged into T3's own settings: every other key stays, and a
  default the admin changed in T3 since agentctl last set it stays theirs (`<data>/hostagent/applied.json` records
  what agentctl set).
- T3 projects (`[[host_agent.projects]]`, name and path), added with `t3 project add` when T3 lacks them; one the admin
  removed in T3 stays removed. A git repository there that root doesn't own (a Windows drive's, another user's) gets a
  `safe.directory` entry in its `~/.gitconfig`.
- `context`: a file its Claude Code imports (`@<file>` in `~/.claude/CLAUDE.md`) and its Codex's `AGENTS.md` names.
- Home and created folders 0700, files it writes 0600 (an existing file keeps its mode).

The trust rule holds for these too: a project or context inside a folder any container mounts writable (agentlab's
rendered stacks, and every container Docker knows, Coolify's included) is left out with a warning, and `doctor`
fails on it. The hub never mounts its T3 data (its database holds pairing links and sessions): Web chat's link to
the newest chat comes from its Accounts app (`/api/t3-app`, its T3 environment id and newest chat id), over the edge
network path the hub already uses, and so does what each phone-ping poll reads (`/api/t3-watch`: the runs and
requests since the hub's mark, the same `watch` of `@agentlab/t3/db/watch` the hub runs on the agents' databases), so
its owner, the first admin, gets the same pings, linked to the chat in the T3 app. It has no Docket tools: Docket reaches agents by dialling into their Accounts app
and can then start and steer chats there, a container driving a root agent, so its MCP server is left out.

## Edge: two passes

The edge (Traefik) routes in two passes so identity-based routing works in every mode and can't be spoofed:

1. **Pass 1, entrypoint `ingress`** (container `:8088`, published `127.0.0.1:8088`; `public` ingress also binds
   `:80/:443`). Per host (`domain`, `hub_domain`, `coolify_domain`): a `headers` middleware deletes every client-sent
   `X-Agentlab-*` header (and `Remote-*` in tinyauth mode) and stamps `X-Agentlab-Site: agent|hub|coolify` → tinyauth forwardAuth (tinyauth mode only) → **gate
   forwardAuth** `/verify` with `authResponseHeaders: [X-Agentlab-User, X-Agentlab-Admin, X-Agentlab-Agent, X-Agentlab-Proof]` →
   service `http://127.0.0.1:8089` (the edge itself, pass 2), Host header kept.
   Containers on an agent network can reach the gate's port, and `/verify` trusts the identity headers sent to it, so
   anyone else would get a genuine proof. A request from inside the cluster's range (`GATE_CLUSTER` = `10.207.0.0/16`) is
   therefore answered only from the edge's fixed address (`GATE_FROM` = `10.207.0.2`); loopback (its own health check)
   and addresses outside the range (Coolify's own network for the core stack, which holds the core services alone) are
   answered. It is named `gate` on the edge network only (joined to the agent networks without an alias), so the edge
   never calls it from its agent-network address.
   With NetBird ingress the same entrypoints are published on the machine's NetBird address instead of loopback, the
   gate's forwardAuth is called with `trustForwardHeader: false`, and the gate reads the peer from the last
   `X-Forwarded-For` entry (the edge's own).
   With Tailscale or NetBird ingress the T3 desktop's frontend has an entrypoint of its own, `t3ingress` (`127.0.0.1:8091`), whose router
   stamps site `hub` (the hub's sign-in decides) and, after the gate, `X-Agentlab-Target: t3-frontend`.
   With the Cloudflare private-network route (`t3_frontend_warp`) the T3 desktop has two more routers on `ingress` (port 80), matched by
   `Host()` alone: `10.207.0.2` → site `hub` → `t3-frontend`, and `10.207.253.2` → site `hub` → the hub. The gate verifies
   Cloudflare Access's `Cf-Access-Jwt-Assertion` on these two hosts (never a cookie), never redirects them and serves only site `hub`.
2. **Pass 2, entrypoint `routed`** bound to `127.0.0.1:8089` inside the edge container, so only pass 1 can reach it.
   Routers match `Header(X-Agentlab-Site, agent) && Header(X-Agentlab-Agent, <id>)` plus the paths below (the site
   header, not `Host()`, is what lets tailscale mode serve agents and the hub on one name); `X-Agentlab-Agent: gate`
   → the gate (menu, picker, "no agent yet"); site `hub` → hub; site `coolify` → host `:8000`. A lowest-priority catch-all
   returns 404.

Two more gate modes exist and are off until `cluster.toml` turns them on. **Webhooks** (`hooks_domain`): the edge stamps
site `hook` (rate limited) and the gate, with no sign-in and no person, answers `X-Agentlab-Hook: github|linear` and a
proof that names the hook; pass 2 sends it to Docket's `/hooks/<integration>`, which checks the integration's signature (Docket answers 404 there until its handlers land).
An integration that is off, or a path that names none, is a 404. **Published port** (`publish_via_gate`): site
`published` is served as the person the port is published to (the first agent's owner), with the same proof.

**agentlab-local's relay** (`hooks_domain`, the same host, so it is off with the webhooks). The person's computer runs a
Cloudflare quick tunnel (no account; its address changes on every start), so the agent's connector never points at the
tunnel: it points at `https://<hooks_domain>/local/<id>/mcp`, the hub's relay (`apps/backend/src/features/computers/utils/relay.ts`). The sheet makes
a one-time pairing code (15 minutes, wrong tries throttled); the command it shows redeems it (`POST /local/pair`) for the
computer's id and token, and the computer then reports its tunnel address on every (re)start and every minute
(`POST /local/<id>/report`, bearer: the token; only a `https://*.trycloudflare.com` address is taken), and may forget
itself (`/local/<id>/forget`). The relay passes `POST` and `DELETE` on `/local/<id>/mcp` to `<tunnel>/mcp` after checking
the bearer token, and the computer's own bridge checks it again. A quick tunnel can't stream, so the MCP endpoint is
plain JSON per request (Streamable HTTP with JSON responses, no GET stream: refused with 405). The edge route `hook-local`
(`Header(X-Agentlab-Hook, local)` plus a `PathRegexp` of exactly `pair`, `<id>/mcp`, `<id>/report` and `<id>/forget`)
reaches nothing else of the hub; the gate names the hook `local` like the webhooks, with no sign-in. The hub keeps one
record per agent (`<data>/computers/<agent>.json`, 0600): its id and token stay when it pairs again, so the connector
never changes.

**agentlab-local's release** (`.github/workflows/local-release.yml`, tag `local-v<version>`): the only release artifacts
anything downloads (the cluster itself builds from the git checkout, never from a release asset). The release job
attests the binaries, `SHA256SUMS` and the install scripts with GitHub build provenance
(`actions/attest-build-provenance`, signed with the run's identity; `id-token: write` and `attestations: write` are on
that job alone) and publishes the bundle as `attestations.jsonl`. `install.sh` and `install.ps1` check the SHA-256 first;
then, where `gh` is 2.55 or newer, `gh attestation verify <binary> --repo <repo> --bundle attestations.jsonl
--signer-workflow <repo>/.github/workflows/local-release.yml` (the bundle makes it offline: no GitHub sign-in needed). A
failed verification, or a release with no bundle where `gh` could have checked it, refuses the install; with no `gh`
(or one too old) the script warns and installs on the checksum alone, as before.

The gate decides everything in pass 1: who you are (per mode), which agent you get (the `agentlab_view` cookie naming an
agent this person may open, else their only agent, else `gate` (the picker)), whether you may (hub: anyone
with an agent; coolify: admins only), and onboarding (below). Routers in pass 2 only follow its answer.

**Several agents per person.** A person may own any number of agents (`owner` repeats). The agents you may open are
the ones you own; an admin's are only their own too, unless `[auth] admin_open_agents = true` (default `false`; `auth.mode
none` has no "someone else", so it always opens all). The `agentlab_view=<id>` cookie picks one of them; with no valid
cookie and exactly one agent you get that one, with several you get the gate's picker (`/_agentlab/`, which also
switches any time). A cookie naming an agent you may not open is ignored.

**Admins and other people's agents.** By default an admin sees another person's agent as status only (the hub's cards:
health, usage, counts, as under "Your hub"; the admin's Manage actions are unchanged); they cannot open its T3 chats, terminal
(`/_agentlab/terminal/`, ttyd, writable), file manager (`/_agentlab/files/`) or browser view: the gate refuses the view
switch (`/_agentlab/view/<id>`, `/_agentlab/t3/<id>`) and ignores a cookie that names it, so pass 2 never routes there.
`admin_open_agents = true` gives that back, for a homelab whose admin is everyone's helper, and then every such open is
written to the admin audit log (below). The host agent is not in the gate's agent list at all, so this switch never
touches it.

**The admin audit log** (`packages/platform/src/audit`): append-only JSON lines, one per admin act on what is someone
else's, written before the act goes on. A line is `{at, service, action, who, target, owner, from, host}`, never a
value, a path, a query string or a header (`from` is the request's `X-Forwarded-For` as the edge saw it, `host` the
requested host). Actions: `agent.open` (the gate: an admin chose someone else's agent at the view switch; only with
`admin_open_agents`), `agent.use` (the gate: their requests reached it, written again only after 10 minutes), and
`secret.read` (the hub: an admin read a secret's value on the Secrets page; `target` is its name). It is `<data>/audit/gate/admin-access.jsonl`
(the gate writes it, as its own uid, in a folder only that uid and root open) and `<data>/audit/hub/admin-access.jsonl`
(the hub, root's), each file created 0600, never rewritten or truncated by agentlab; `<data>/audit` is root 0700. When
a line cannot be written the act is refused (a 403 at the gate, a refused read at the hub), so nothing happens
unrecorded. Rotate it with logrotate (`copytruncate`) or ship it with a host log shipper, and `chattr +a` the files if
the file system has it. Secrets of another person's companion or channel are not on an admin's Secrets page at all
(`mineSecret`): an admin reads only the cluster's own secrets (tokens of the cluster) and their own companions'.

## Security model

1. **Nothing listens publicly** except with `public` ingress. The edge's ingress is on host loopback; only
   `cloudflared` or `tailscale serve` on the host reach it (with NetBird, the edge listens on the machine's NetBird
   address alone and the firewall takes new connections only from the NetBird interface). Agent containers publish no host ports.
2. **Identity is checked on the server**, never taken from the client: in pass 1 the gate verifies the Access JWT
   (cloudflare), reads a header that `tailscale serve` / tinyauth set and that pass 1 deleted from the client
   request first, or (NetBird) resolves the connection's own source address through the management API; a
   client-sent forwarding or identity header is never read in that mode. In every mode the gate also refuses a request
   to `/_agentlab/terminal`, `/browser` or `/files` (tools with no sign-in of their own) whose `Origin` is not the
   request's own host, so another site's page cannot open the terminal's WebSocket from a browser the network
   identifies (Tailscale, NetBird); a request with no `Origin` is no page. Pass 2 is unreachable from outside the edge container. The gate is the only place a sign-in is
   checked: it signs its answer with `X-Agentlab-Proof` (an HMAC with `<data>/secrets/gate/session.key`, which `apply`
   creates in every mode but `none`; `@agentlab/platform/auth`'s proof), and the hub and Docket trust `X-Agentlab-User`
   only with a valid proof (so does the gate's own pass 2, whose port containers on the agent networks can reach), so a
   request that reached them some other way can't name someone. Docket checks it with
   its own copy of the key, which `apply` keeps in `<data>/secrets/docket/gate.key`.
3. **Agents can't see each other or open connections to shared services.** Each agent sits alone on its own Docker
   network `agentlab-<id>` with a fixed subnet; the edge, gate, hub and its companions join it. `agentctl install`
   writes nftables rules (table `agentlab`): an agent container may not open NEW connections to anything on its
   network (the edge, gate, hub and companions connect to it, never the reverse) or to the host (Docker's DNS answers inside the container, so names still resolve). Replies
   are allowed. The agent's File Browser sidecar (`files-<id>`) is held the same way, at its own fixed address `.3` on
   the agent's network (the agent is `.2`, both below the network's dynamic range `.128/25`): it answers the edge but
   opens nothing. No rule names an agent or sidecar as a destination, so the edge dialling the sidecar is never stopped. This is what makes trusting `tailscale serve` / tinyauth headers safe. The rules know an agent by its
   address on `agentlab-<id>`, so an agent container is kept on that network only: Coolify connects every container
   it deploys to a network of its own, and `apply` (then the watcher, whenever Coolify recreates one) takes agents
   off it again.
4. **Containers are isolated by Sysbox** (`isolation = "sysbox"`): each agent is a user-namespaced container with
   default seccomp/AppArmor, and runs its own dockerd as container root (an unprivileged host user under Sysbox),
   started through a single sudo rule; everything else runs as the agent user. `isolation = "unconfined"` is the WSL fallback (Sysbox
   can't run on WSL) and is meant for single-person setups only; `agentctl doctor` warns about it when more than one
   person has an agent.
5. **Storage is a choice** (`[storage] mode`): `shared` (default) puts every agent under one pool, either a plain
   directory or, with `pool_size` set, a fixed-size ext4 loop image so agents can't fill the host; `per-person` gives
   each owner their own fixed-size image (`[storage] person_size`, overridable per agent owner) shared by all their
   agents, so one person filling a disk can't stop anyone else. `person_size = "auto"` splits the host disk, minus
   `host_reserve`, evenly between the owners, so adding a person shrinks the others' disks and removing one grows them.
   `apply` grows a disk live. It shrinks one offline (that owner's agents stop for a few minutes), never below its data
   plus 10 %, never while one of its agents is mid-turn, and only with room on the host for the blocks it moves:
   resize2fs works through a loop device with an undo file, the result must check clean before the image is cut, and
   anything else rolls it back. An image with an undo file left beside it (a crash mid-shrink) is not mounted at boot;
   the next `apply` checks it and rolls it back if needed. The images are sparse, and the watcher's janitor trims
   them nightly so space freed inside goes back to the host. The janitor keeps either tidy.
   The hub's Manage agents page queues these changes (add, resize, remove, disk sizes) as jobs in the host's queue; the
   watcher runs each as `agentctl` in its own systemd unit, one at a time, with the log streamed back to the page.
6. **T3 has its own sign-in too.** T3 only answers paired devices (bearer sessions from one-time pairing links), so
   even a routing mistake doesn't open someone's chats.
   **T3 Connect gives no way in unless an admin says so.** T3 Connect is T3's cloud relay: a tunnel from the agent to
   Cloudflare that any device signed in to the same personal T3 account reaches the agent through, without the gate,
   Cloudflare Access, WARP posture, the per-person rules, admin revocation or the audit log: access would follow a T3
   account, not the company's identity. Its relay also carries T3's phone notifications, which need no way in.

   | `connect`             | in the hub                      | the agent's policy | port 7844 | trusted devices |
   | --------------------- | ------------------------------- | ------------------ | --------- | --------------- |
   | `false`               | Off                             | denies T3 Connect  | dropped   | revoked         |
   | `"publish"` (default) | Notifications only              | manages nothing    | dropped   | revoked         |
   | `true`                | Notifications and remote access | manages nothing    | open      | kept            |

   One source of truth, cluster.toml: an agent's own `[[agents]] t3_connect` when set, else `[t3] connect`, which also
   covers agents added later. It goes either way (one person off while everyone else has notifications, or more than
   everyone else). The hub's Manage agents page (admins only) queues `agentctl t3 set`, a job like any other;
   `agentctl config` and `agentctl doctor` show the value in effect per agent. Allowing links nobody: each person signs
   in to their own T3 account. The enforcement layers, none of which changes agentlab's own routes (pairing, Open T3,
   the companion bridge and the T3 desktop frontend never use T3 Connect, and linked environments are a separate T3
   setting that the policy leaves as it is):
   - **T3's managed policy.** The image ships `/etc/t3code/policy.json` (root-owned, 0644, the agent user can't write
     it): `{"schemaVersion": 1, "organization": "agentlab", "limits": {"connect": false}}`, and nothing else, so no other
     T3 behaviour changes. T3 reads it at its start and enforces it for every client. Every agent also mounts one of three
     rendered folders read-only over `/etc/t3code` (`<data>/rendered/t3-off`, the same text, `rendered/t3-open`, a policy
     that manages nothing, or `rendered/t3-publish`, the same with `"organization": "agentlab (remote access off)"`, which
     T3 shows and our T3 frontend words its locked switches by) by its effective value, so an agent on its own image gets
     it too. The value reaches the
     container as `AGENTLAB_T3_CONNECT`, so a change recreates, at once, the containers of only the agents whose value
     changed: a running chat stops, T3 picks it up again, and the hub says so before an admin confirms. T3 refuses to
     start on a policy it can't read, so T3 must be a release that has managed policies and `limits.connect` (0.1.7 or
     newer; before it T3 ignores the file, and the firewall rule still stands), which every agent's tools updater keeps
     it at.
   - **What the policy can say** (T3 0.1.18): `limits.connect` is a yes or no, and `limits.clients` without `remote`
     also denies Connect (and every other remote client). Publishing agent activity and remote access are not managed
     settings (`t3 policy settings` lists none for either), so no policy expresses "notifications only": the pairing
     scope (above), the firewall and the watch do.
   - **Notifications only** (`"publish"`): T3's phone notifications and Live Activities go through the relay but need no
     tunnel (`t3 connect link --publish-only`). Activity goes out (chat and project titles, the model and what the chat
     is doing), and nothing comes in.
   - **The person's own sign-in.** The Notifications page lists the viewer's agents with their link: Connect runs T3's
     headless link in the agent (a sign-in link and a code, shown to the owner alone, admins included out; neither is
     logged or stored; none is asked while the CLI's stored sign-in is still valid), Disconnect stops publishing and signs
     out. T3 picks a new link up when it starts, so a job on the agent's queue (no data) restarts T3 once no chat is
     running; a restart that fails shows on the row. Remote access is offered only where allowed. Whether a link has a
     tunnel is T3's stored tunnel config (`~/.t3/userdata/secrets/cloud-endpoint-runtime-config.bin`), not `linkMode`,
     which reads `managed` for a link made in an app. An app that turns activity off unlinks (T3's doing), and the row
     then reads Off.
   - **The agent's own watch** (`agent-t3-connect`, supervisord's `t3-connect`): when T3 Connect isn't allowed it revokes
     every device T3 Connect had trusted (`t3 auth connect-device revoke`), logging one line with the count and never a
     device, and writes `~/.config/agent/t3-connect.json` (on/off from `t3 status --json`, allowed, devices revoked), which
     the Accounts app puts in the agent's card. The hub shows a warning ("T3 Connect is on") for an agent where it is on
     although its value doesn't allow it; `agentctl doctor` says the same per agent.
   - **Off and on again.** Turning an agent off unlinks it: T3 drops the link and its sign-in when it starts on the
     policy (a `"publish"` link too), and allowing it again doesn't bring them back. So while it is allowed the watch
     remembers the agent's link in the same state file, and marks it lost once it is turned off. Allowed again, an
     agent that was linked and isn't asks its owner alone to reconnect: a row in Waiting on you and a card on the
     agent's page, both leading to the Notifications page; `agentctl doctor` warns too. An agent never linked, or
     unlinked by its person, is asked nothing, and one that is off is asked nothing.
   - **The firewall.** The tunnel (`cloudflared`) leaves an agent on TCP and UDP port 7844, so the rules drop an agent's
     packets to that port in the forward chain unless that agent's value is `true`. The relay's own name (`relay.t3.codes`)
     shares Cloudflare's addresses with ordinary websites, so no address list could name it and none is kept.
     The agent user can reach root inside its container (it is in the `docker` group), so the policy file is a guardrail
     against a person turning T3 Connect on, not a wall against someone set on it; the firewall rule and the host's own
     gate are what stand outside the container.
   - **The host agent** (`[host_agent] t3_connect`: `false`, the default, or `"publish"`; `true` is refused, since it is
     root on the host; `[t3] connect` is not for it). Its devices never get `relay:configure`, so T3 itself keeps remote
     access locked for them; no firewall rule, policy file or watch is added on the host (T3 reads its policy only from
     the machine-wide `/etc/t3code`). `"publish"` gives its owner a row on the Notifications page with the same Connect,
     Disconnect and idle restart as an agent's (its Accounts app, its supervisord's `t3`). Set it with
     `agentctl t3 set off|publish --agent host` or on Manage agents; either restarts the host agent. `off` through them
     also unlinks its T3 (`t3 connect unlink`); edited by hand, `agentctl doctor` warns that it is still linked.

7. **Volumes are the only folders agents share** (`[volumes.<name>]`, none by default): a host folder bind-mounted
   into the agents it names (every agent unless `owners` or `agents` narrow it), read-only unless `read_only = false`.
   A writable one may only go to one person's agents: what an agent writes there (a skill in `~/.agents`, a script)
   runs in the others, so only a read-only volume crosses people. Targets stay
   out of the agent's own state (`~/.claude`, `~/.t3`, `~/.config`, ...), sources out of system folders and out of
   `<data>` except `<data>/volumes` and `<data>/shared`. A writable volume is container-writable, so the host agent
   never loads from it. A shared build (see "Shared builds") is not a shared folder: the file passes through agentlab,
   which dials each agent for it. It crosses people only when an admin set `[builds] share = "everyone"`, only to an
   agent that already holds the key (a hash of the source), and it is data the asker chooses to run.
8. **An admin sees status, not insides.** Admins (listed in `auth.admins`) see every agent's status in the hub and can
   open the hub; they cannot open another person's agent (chats, terminal, files, browser) unless
   `[auth] admin_open_agents = true`, which is off by default (admins always open their own agents), and they never
   read another person's secret values (a companion's or channel's secrets are their owner's alone). Turned on, every
   open, and every secret value an admin reads (the cluster's own), is in the admin audit log (see "Edge: two
   passes"). People should be told which way their cluster is set.
9. **The host agent is root on the host** (`[host_agent]`, off by default): only admins see it on the hub, T3 answers
   only devices paired from there (or `agentctl host-agent pair`), and trust flows host → containers only: it never
   reads a container-writable path or routes through a container, and containers can't reach its ports.

## Hostnames and routing

First-level hostnames, so Cloudflare's free Universal SSL covers them and no wildcard DNS is needed:

| Host                                                                 | What                                               | Who                                          |
| -------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------- |
| `cluster.domain` (e.g. `agents.example.com`)                         | **your own agent**, chosen by who you signed in as | anyone with an agent; admins                 |
| `cluster.hub_domain` (e.g. `agents-hub.example.com`)                 | the hub, scoped to you (see "Your hub")            | anyone with an agent; admins                 |
| `cluster.coolify_domain` (optional)                                  | Coolify UI (`host:8000`)                           | admins                                       |
| `cluster.hooks_domain` (optional, off by default)                    | webhooks, and the hub's relay for `agentlab-local` | the integration's signature; a code or token |
| `cluster.pair_domain` (optional pattern, e.g. `{id}-t3.example.com`) | one agent's T3 for the desktop/mobile app          | T3's own pairing only                        |
| `auth.tinyauth.domain` (tinyauth mode)                               | tinyauth's login page                              | anyone                                       |

In `tailscale` mode there is one MagicDNS name: `domain` is served on 443 and the hub on `auth.hub_port` (default
8443), each by its own `tailscale serve` mapping onto its own ingress entrypoint; `pair_domain` isn't needed (apps on
the tailnet carry identity).

In `netbird` mode `domain` is this machine's name on the NetBird network (`<peer>.netbird.cloud` on NetBird cloud, the
account's DNS domain otherwise; a custom zone or the peer's `100.x` address also works) and one name serves both: the
agents on `auth.netbird.port` (default 80) and the hub on `auth.hub_port`, plain http. NetBird's DNS only resolves for
peers, so the name is private to the network; `agentctl doctor` checks that `domain` is the daemon's own name.

Plain-http links (published ports) use the machine's short tailnet name (`http://box:7190` for box.tail1234.ts.net):
`cluster.short_host`, or when that is empty the MagicDNS domain's first part if the host resolves it to the same
address (`agentctl address`; the hub's Manage page sets it). The full name stays beside it, and HTTPS keeps the full
name its certificate names; T3 pairing links keep the address they were made from.

On `cluster.domain`, paths decide the tool:

| Path                   | Goes to (inside the chosen agent)                                                                                                                                                                                                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/_agentlab/`          | menu (served by the gate): your links, onboarding status; pick or switch among the agents you may open                                                                                                                                                                                                                            |
| `/_agentlab/accounts/` | Accounts app `:8790` (prefix stripped): its redirects (its JSON API takes only the hub's and the gate's Accounts key, or a companion's own bridge key on the bridge); its UI is the hub's agent page. `/_agentlab/accounts/browser` is what "Browser" links to: the viewer while a browser is open, else a "no browser open" page |
| `/_agentlab/browser/`  | noVNC `:6080` (prefix stripped; websocket at `/_agentlab/browser/websockify`)                                                                                                                                                                                                                                                     |
| `/_agentlab/files/`    | the agent's file manager (`files-<id>` sidecar, File Browser, base URL `/_agentlab/files`, no auth of its own)                                                                                                                                                                                                                    |
| `/_agentlab/terminal/` | ttyd `:7681` (ttyd runs with `--base-path /_agentlab/terminal`, prefix NOT stripped)                                                                                                                                                                                                                                              |
| everything else `/`    | T3 `:3773`                                                                                                                                                                                                                                                                                                                        |

`/_agentlab/view/<id>?next=/path` (any agent you may open) sets the `agentlab_view` cookie; `/_agentlab/view/me` clears it.

## Onboarding and pairing

People use their own Claude / Codex accounts, so a new agent starts at onboarding, not T3:

1. **Onboarding** (the person's hub, `https://<hub_domain>/agents/<id>/onboarding`, backed by the agent's Accounts API): sign in to Claude Code and/or Codex (device-code flows), add connectors /
   MCP servers, optionally GitHub (`gh auth login` device flow). At least one AI sign-in is required to finish; the
   Accounts app records completion in `~/.config/agent/onboarded` and serves `GET /api/onboarding` → `{done, steps}`.
   Agentlab's own connectors are what an agent uses: the connectors of the owner's claude.ai account stay hidden from
   its Claude Code (`env.ENABLE_CLAUDEAI_MCP_SERVERS=false` in `~/.claude/settings.json`) until the owner turns on the
   Sign-ins page's "Claude.ai connectors" switch (`claudeai_connectors` in `~/.config/agent/settings.json`, off by
   default, applied by the Accounts app at every start; see `image/README.md`).
2. **The gate enforces it**: in pass 1, a request for T3 (`/` paths) on an agent whose onboarding isn't done gets a
   302 to `https://<hub_domain>/agents/<id>/onboarding` (the gate asks `http://agent-<id>:8790/api/onboarding` with the agent's Accounts key, caching `done`; admins
   viewing someone else are not redirected).
3. **"Open T3"** at the end of onboarding mints a one-time T3 pairing link (`t3 auth pairing create --ttl 5m`) for this browser and
   redirects to it on the same domain, so the browser gets its T3 session without copying anything.
4. **Pair the desktop or mobile app** (the person's hub, any time): mints a pairing link + QR code (`t3 auth pairing create`) whose host
   is where the app can reach this agent's T3:
   - `cloudflare-access` / `tinyauth`: this agent's `pair_domain` (e.g. `sara-t3.example.com`). Those hosts skip the
     browser sign-in (apps can't do it) and go straight to that agent's T3 (pass 1 router → strip headers → agent
     `:3773`, no gate), which only accepts paired sessions. `agentctl cloudflare setup` covers them with a separate
     Access application whose policy is Bypass. Without `pair_domain`, app pairing is unavailable and the page says
     why.
   - `tailscale`: the tailnet URL itself (identity comes with the connection).
   - `netbird`: the NetBird name itself, over plain http (identity comes with the connection: any device the person
     adds to NetBird is them at once, with no per-device pairing step beyond T3's own pairing token).
     Paired devices are listed and revocable (`t3 auth session`).
5. **Every "Open T3" lands signed in.** A chat button on the hub first tries the T3 app (`t3code://threads/<env>/<id>`)
   when an app of this device's kind (phone or desktop: T3 apps hold bearer sessions, `GET /api/t3-apps`) is paired
   with that agent and this browser hasn't seen it fail; if the page is still visible and focused 1.6 s later, it goes
   to the web instead and remembers that for a week. The web way is `GET /api/agents/<id>/t3?to=<path>`, a redirect.
   T3 keeps a browser's session in an HttpOnly cookie on its own host and answers `/api/auth/session` for it, so only
   whoever serves a page on that host can tell whether this browser is signed in and set a new cookie: the hub when T3
   is published on a port of the hub's own host (cookies ignore ports), else the gate at `/_agentlab/t3/<id>?next=`
   on the cluster domain (the view switch plus the sign-in). Either one passes the browser's `t3_session_*` cookies
   to the agent's Accounts app (`POST /api/browser-session`, which alone talks to T3); when T3 doesn't take them, it mints a one-time browser credential (`t3 auth
pairing create --ttl 5m`), redeems it with T3 (`POST /api/auth/browser-session`, as the browser's user agent and
   address) and hands the browser T3's Set-Cookie with the redirect, so the credential never reaches the browser, a
   URL or a log. Only the agent's owner is paired; an admin opening someone else's agent is sent there plainly, and so
   is anyone when T3 doesn't answer. The host agent's owner is paired the same way, by the Accounts app on the host. The hub route refuses a
   `Sec-Fetch-Site: cross-site` request.
6. **One place for all of it.** Pairing links, the device list, revoking a device and the browser sign-in above (and
   `agentctl host-agent pair`, run as the host agent) go through `@agentlab/t3/auth` alone, with typed errors and one
   wide event per call; `scripts/boundaries.ts` refuses `t3 auth` calls, T3's session cookie and its auth endpoints
   anywhere else.
   A device paired from the hub may change what links T3 Connect in the T3 app (`relay:configure`) only where the agent's
   value is `true`. Under `"publish"` T3 itself locks its T3 Connect switch for the device, and Publish agent activity goes
   on and off while the agent is linked. The host agent's devices never have the scope. T3 can't take a scope from a
   paired device or add one, so one paired before has to pair again.

## Companions the agent can change

Nobody orchestrates the cluster from outside, so each person's own agent (Claude / Codex in their T3) must be able to
customize its companions: add a feature, change the persona, remove a behaviour.

- **One record per companion, on its agent.** `~/.config/agent/companions.json`, written only by the Accounts app
  (`apps/backend/src/features/companions/utils/records.ts`): name, @handle, role and prompt, model (default or fast), its Docket tools, the agent's
  connectors it may use, and `container` (its bot's name on the cluster, or empty). The hub (the owner's Docket
  routes), the image's `companion` command (through the Accounts app on `127.0.0.1:8790`, with the agent's Accounts key) and the `/companion` skill
  all edit this one record. A companion's chat apps are never stored there or anywhere of the companion's: they are
  the channels it is attached to on its person's channels service (`<data>/state/channels.json`).
- **A companion needs no chat app.** Without `--bot` (`companion create <name>`) it is only a record: an
  @mention on Docket starts a T3 chat on the owner's agent in its role, and it answers in the thread. No container, no
  secrets. `companion bot <name>` later gives the same record a bot (everything below), `channel attach <id> <name>`
  puts it on a channel, and `companion remove` drops the record (and the bot).
- **Docket's MCP server decides each chat's tools.** The Docket service serves the board's operations as tools
  (search, read, create, update, move, comment, react, link, sub-issue, start work; never merge or delete, and
  stop, resume, answer and archive only on the owner's agents' board, below; `apps/backend/src/features/docket-mcp`).
  Claude Code and Codex start the stdio relay `/usr/local/bin/docket-mcp`, which posts
  each message to the Accounts app on `127.0.0.1:8793` with the agent's key (`~/.config/agent/docket-mcp-key`, 0600;
  another agent's key is refused) and the chat's T3 thread (`T3CODE_THREAD_ID`, which T3 sets in every chat's
  environment); the Accounts app sends it on over its Docket link, saying which companion the chat speaks for and,
  for a run's own chat, which run. Docket grants a thread to a companion as it starts
  that companion's chat (an @mention, or the companion bot's `/api/t3/start` with `companion: <name>`); while such a
  start runs, an ungranted thread's request waits for it, and past 20 s gets no tools. A granted thread is offered
  only the companion's tools and any other call is refused; every other chat gets the owner's set for the agent's own
  chats. This holds the model and prompt injection to the owner's choice; it is not a sandbox (a chat is still the
  agent's user with a shell). The agent's other connectors are direct tools in every chat, which T3 can't hide per
  chat, so a companion's `connectors` are said in its prompt only.
- **A new chat's project** is chosen by, strongest first: the repository (a review), a project the ask names, the
  project the owner gave the person asking (`person`; the companion's `person_projects` setting, read across the
  accounts their people list joins), what the thread or past chats say, the default. In the owner's one-to-one chat
  with them it holds for the owner's asks too. The owner sets it with `/assign`
  in a chat app (the answer goes to them alone), in the hub, or through the agent (`companion project`, a `project`
  request). Both of the latter are calls on the companion's API (`hubCompanion.projects`, `.project`): only the
  companion reads its T3's projects and knows who is who.
- **One builder writes every brief, from one context table.** What a companion tells its agent (a task, a follow-up, an
  errand, a decision, a nudge) or the triage model is built by `features/briefs`: `utils/parts.ts` holds the named parts
  (the outbox rules, attachments, who hears what), `utils/context.ts` the "where and who" part and the messages around a
  request, and `utils/kinds.ts` one plain function per kind of brief, each listing the parts it needs in the one fixed
  order. The messages around a request follow one table (`packages/platform/src/chat/context.ts`), a row per kind of
  conversation: the self chat and a DM with the companion (3 days, 20 messages), a person's 1:1 chat on the owner's
  account (3 days, 20, read as the conversation the request continues), a group (15 minutes, 12), a thread (all of
  it, or as far as the app lets the companion see), a reply to the companion's own message and a reply to someone
  else's (the replied-to message is found among the last 100 and marked). Every transport reads its lead-up by its row
  and the brief's framing sentence comes from the same row. The agent reads a conversation and the people in it by name
  only, never a phone number (a WhatsApp contact with no saved name is "a contact with no saved name"; a refusal names
  one by an alias, `contact:<8 hex>`, which a later send accepts); a new task's outbox folder is `t-` and 12 hex of a
  hash of its conversation, while a task already open keeps the folder it was told (`task.outbox`); a number typed as an
  @mention in a message reaches the agent as the person's name too, and the name the agent was told is accepted as an
  outbox `"to"`. `arch-check`'s `prompt-text` rule fails prompt text composed outside the builder: a sentence handed to
  a chat (`t3`, `chats`, `chatState`, `tasks`, `cases`), directly, through a variable or through a helper of the same
  file. The review prompts keep their own constants (named in `scripts/arch-check.ts`); the builder also holds the
  mention, ping, hand-over reminder and review-control briefs, and the one text a chat is told to continue after a
  limit (`briefs.resume('limit')`, which the agent's wait for a limit to reset sends as well). The watches' and runs'
  prompt modules (`watches/utils/prompts.ts`, `runs/utils/pipeline.ts`) are built from those features' own records and
  stay beside them.

- **A companion fetches a file it found, never one it was not called for.** An outbox item `{"type": "fetch", "file":
"<id or link>"}` (`features/outbox/utils/fetch.ts`) saves a file the agent saw in a search or history result into
  its own outbox folder and answers in `fetched.json` (fetched with its name, or refused with the reason). Only a task the
  owner started may fetch; the chat app reads it with the owner's own token (Slack `files:read` user scope, `fetchRef`)
  and only when the owner is in a conversation it was shared in, under 50 MB; the other apps refuse in words. Nothing
  is sent by fetching: a message that carries the file still goes through the outbox's checks and the owner's approval.

- **The `channels` MCP server sets up the owner's channels from the agent's own chats.** `/usr/local/bin/channels-mcp`
  is the same relay, to `127.0.0.1:8793/mcp/channels`; the Accounts app serves it (`apps/backend/src/features/channels/mcp.ts`)
  to a thread granted to no companion and started by none through the bridge only (a companion's chat is refused,
  with a record or not). Its tools (`apps`, `list`, `status`, `create`, `attach`, `detach`, `move`, `rename`, `whatsapp_link`, `wait_live`, `people`) are request files like the
  `channel` command's; the host answers the reads (`channel-list`, `channel-people`, `channel-link`) at intake from the
  owner's channels service (`apps/backend/src/features/channels/utils/reads.ts`), with the result's `data`. The person is always
  the asking agent's owner, never a tool argument, and another person's channel is refused in the words of a missing
  one. Secrets never pass through a tool: `channel secret <id> <key>` takes the value on stdin (a T3 `request_secret`
  file), checks it with the app first (Slack `auth.test` / `apps.connections.open`, Telegram `getMe`, Discord
  `users/@me`) and prints what the token is, never the value.

- **The code lives in the agent's workspace.** `agentctl apply` seeds `/workspace/companions/<name>/` (host:
  `<agent path>/workspace/companions/<name>/`) once from the companion template as a git repo (initial commit
  "from agentlab <version>", branch `template` at that commit, remote `upstream` = the repo) and never overwrites it.
  The template is the companion's part of `apps/backend` (its entry file and what that imports) with the workspace packages it imports under `packages/` and its own `bun.lock`
  (the release build's `dist/companion-template`), so a checkout is a small Bun workspace of its own.
- **Template changes arrive as merge commits** (`agentctl apply`, so also every `agentctl update`): a changed
  template becomes a new snapshot commit on the checkout's `template` branch (git plumbing, the working tree is
  untouched), merged into the checked-out branch only when the tree is clean and the merge has no conflicts (a
  conflicted file whose template version already contains all of the checkout's changes to it counts as clean). Then
  the companion restarts and must come up (running, or "not configured"); if not, exactly that merge commit is undone
  and it restarts again. Conflicts are aborted, reported as "needs merging" and handed to the agent (a T3 chat asking
  it to merge, once per template version). Git runs as the checkout's owner, never
  root, and a checkout or `.git` that is a symlink is skipped. A checkout still on the Python companion (no
  `package.json`) takes the TypeScript template whole in one merge commit (the TypeScript tree, the Python history
  kept), restarts on it and is never rolled back; when it had changes of its own, its agent gets a T3 chat asking it to
  port them (`git diff` of the checkout's own commits). Results: the one record `<data>/rendered/companions-template.json` (agentctl's status and the hub's
  `templateUpdate` read it), `update.json`, `agentctl status`.
- **The companion runs that code.** `agentlab/companion` is a base image (Bun + the template's dependencies, installed
  from its `bun.lock`); the container mounts the checkout read-only at `/app`, and its launcher runs a copy of it with the
  image's dependencies linked in (and the checkout's own `packages/` as `@agentlab/*`). Its chat apps are the
  channels it is attached to on its person's channels service (`entry/channels.ts`), passed as `COMPANION_CHANNELS`
  (defaults first): one bot, a remote transport per channel. The service holds every connection and chat secret
  (Slack Socket Mode, Telegram long polling, Discord's gateway, all outbound only; WhatsApp through GOWA, a bridge per
  channel that agentctl runs beside the service on a network only the two share; the bridge is a linked device of the
  owner's own number, so a companion writes only in their self chat or a chat they called it in; a poll is WhatsApp's
  own, its votes back through the channel as `vote` events:
  `apps/backend/docs/companion.md`, "WhatsApp"). Which of its apps is home and which the owner turned off are the service's
  too, with the values of its features and where each channel stands (on each attachment, `GET /api/channels/settings`
  and `POST /api/channels/setting`; `GET /api/channels`): the hub reads and asks, the companion asks at start and is
  told of each change, and neither keeps a copy. The hub's wording and Slack-only settings (errands, team mode, dry run:
  they need the owner's Slack user token) follow its channels' apps; the bot's `heartbeat.json` says `apps` too. One
  agent can have two companions side by side: each has its own container, secrets folder, queue and state.
  **Vacation mode** (Slack only, off by default, the owner's own switch on the companion's page, with an optional "back
  on" day, a digest time and a note) answers for the owner while they are away. Every place is on unless the owner turned it off: direct
  and group messages as one choice, and each channel the companion is a member of, now or later. The setting
  (`vacation_off`) stores the exclusions, so a channel the companion joins is on at once; an earlier release's
  allow-list (`vacation_places`) is converted once, when the companion's channels are known, into the places it left
  out (direct messages unless it had them, and each member channel it lacked), and then removed. The page lists direct
  messages, then the channels the companion is in by name, each with its switch, and the channels it is not in
  collapsed below without switches. A message is in scope when it is a direct message, a group message with the
  owner, or in a channel names the owner or replies to them in a thread they started or wrote in; bots, the owner,
  edits, and a bare @channel or @here are never in scope. A message to the companion itself (a tag of it in any
  channel it can see, or a direct message to it) counts too, in every place whatever the owner turned off, unless its sender may give the companion
  work (the access list; the owner always may): theirs is an ordinary task. Vacation mode never takes what the
  companion already does with a message: the requests channel, the owner's and allowed people's tasks, job commands, PR
  watches and PR review requests all route as with the mode off; only a message to the owner, or to the companion by
  someone who may not give it work and is not asking for a review, is vacation's. Messages of one person in one
  conversation are one conversation, answered once: a message waits only while more are arriving (three seconds after
  the last, twenty at most after the first). A first look on the cheapest tier of the agent's provider (the message and
  nothing else) tells whether the message asks nothing (a greeting, thanks, an FYI); that one gets a plain template
  note that the owner is away, with no draft turn and no check, in about half a minute. Everything else gets the full
  process below, in about two minutes, and the case records which tier did each step and how long it took. The owner's user token (with `search:read`) is only ever used to read: to hear
  those messages and to search the owner's own earlier words for tone, never to write. The companion answers in its own
  name, in the thread for a channel and in its own direct message with the sender for a direct one, and every reply
  starts with a fixed marker line saying it is written on the owner's behalf. Each message is an errand-like case
  (`audit.via` = `vacation mode`) drafted by a turn that sees only that conversation, the owner's records and the
  owner's own earlier words (never another conversation's name or content), on the standard tier; the history search
  runs beside the conversation's own history, is one quick search with a few results and a time limit, and the draft goes
  ahead without what is not in by then. The owner wants to be off the loop and replies to come quickly: every
  outgoing draft gets one quick check, a single call on the quick tier (the same kind of call as the companion's other
  triage: a JSON verdict), one of three. Clean: it goes at once without the owner's OK. Missing information or
  uncertainty is no reason to ask the owner: the reply says what is known and that they will confirm when back. Fix:
  the agent can repair it alone (a claim nothing backs, a promise the owner never made, files mentioned but not
  attached, thanks for something nobody said, a wrong detail or tone): the draft is replaced and goes back to the
  agent with the check's reason as an instruction, nobody is asked and nothing goes to the sender; the new draft is
  checked again, and one that still needs a fix is held whole for the owner (code never cuts a draft). A send-back is
  the check's word, never the owner's (nothing records or traces it as the owner writing, and no "Queued" notice is posted
  for it) and is about one draft: while the agent's turn runs it is held, and when the turn ends it is dropped, with a
  trace line saying so, if a newer reply to the same sender stands by then (under check, cleared, waiting for the owner or
  sent), so the agent never reads it and drafts a duplicate. When the deep tier sent a draft back, the next draft of that
  reply is checked by the deep tier too, never by the quick tier alone. What the owner wrote in the case's thread backs the
  draft in the check's brief: a claim they directed is not unbacked and never held for them. A message of the sender in
  the case's thread, tagged or not, starts a new round once a reply went, and a turn that ends with the sender's reply
  refused and nothing sent tells the owner so in their direct message, whatever the agent said. Each reply has its own fix (a reply that goes out, a decline or a
  newer message from the sender starts the next one afresh); an agent that answers a fix with no reply leaves a sender
  nothing has reached yet with the standard away note, under the same rules, and one already told in peace. Owner: a narrow
  list only the owner may decide: granting or changing access, sharing private, production or customer data the
  sender is not plainly entitled to, changing customer or production data, a commitment on the owner's behalf about
  money, dates, contracts or hiring, and anything legal or HR. An owner verdict is escalated: the sender gets a short
  holding reply at once (the owner is
  away and it was passed to them, nothing of the matter or the draft), and the owner is asked in two places that are one
  decision, the reply decision of the outbox: a card in the case's thread in their direct message and an item in Needs
  you, each with who, where, what was asked, the draft and the reason, and Send as is, Change it and Don't reply (Change it
  asks what to change; the buttons stay until the owner tells the agent something). Any instruction of the owner's for
  the case (a message in its thread, a change typed in Needs you, or a message in T3) replaces the held draft, whose
  card loses its buttons, and goes to the agent, never to the sender as written; its new reply is checked and held on
  its own. Nothing the owner types is ever sent to the sender as is. Acting in either
  place settles both, and the real reply follows in the sender's thread or direct message. Only when the quick check is
  unsure (borderline) does the deep tier decide, once, as the tiebreaker, and it must choose one of the three (a deep
  check that cannot, is held for the owner); it is never asked by default. The owner's "approve first" setting on a
  reply and the card's Send as is, Change it and Don't reply are unchanged: they only apply to what is held. The code
  keeps its own rules whatever the check says (short, no link to another conversation, the sender is a team member, one
  reply per message, one per conversation per half hour). A reply may carry the files the agent attached, and only
  those (the agent is told to attach what it means to send; a file it mentions but does not attach is a fix): the check
  is shown them (images as images through the bridge's triage call, which reads them from the companion's folder in
  the agent's workspace; small text files quoted; any other file by name, type and size), a file whose content it
  cannot be shown holds the reply for the owner, whose card shows the files, and Send as is sends text and files; a
  teammate's reminder carries none. The reply goes through the outbox like any send (recorded
  in the ledger with a note saying it was automatic); the draft, what each check said and the time from the message to
  the reply are kept in the case, and the time is logged. A check that meets the provider's usage limit waits for its
  reset, and the sender is told at once that a reply is on its way; so does a message whose chat could not start for
  the same reason; neither fails. The owner is told of each reply in their direct message with the
  companion, the mode switches itself off at 00:00 on the day the owner is back (`vacation_until`, saved as that day,
  `2026-12-20`, and read in the owner's own time zone: their Slack profile's, kept in the team ledger, UTC until it is
  known, never the host's; an end an earlier release saved as the last second of a day is converted once, when the
  zone is known, to the next day, any other saved moment stays that moment), and a daily digest (also one when it
  ends) tells the owner the day in as few words as possible. The daily one goes at the owner's digest time
  (`vacation_digest_time`, HH:MM in their zone, 20:00 until they pick one), at the first pass at or after it, once per
  local day (the record's `digestDay`): a mode that begins after that day's time has its first digest tomorrow, and a
  new time counts from the next day that has had no digest. A digest is one short message in their DM with the parts
  **Done** (what the team got done), **Reminded** (who, of what), **Toward your goals** (on track or at risk, a line per
  goal), **Needs you** (only what nobody but the owner can do and is still open at the digest: held replies not
  answered yet, replies that could not go; a teammate waiting on a teammate is never listed there, at most a risk under
  the goals), each only when it has something, and one line of counts for the replies sent for them. The counts are of
  conversations (one sender's, in a thread or a direct message), not events: each conversation of the period is counted
  once, in the one place it stands at the digest (answered for the owner, waiting on the owner, needed no reply, could
  not be sent, still being answered), so the line adds up; a person who wrote three times and got two replies is one
  answered conversation, and a hold the owner answered is answered, not waiting. A hold still waiting on the owner at a
  digest carries into the next period, so every digest lists it under Needs you and counts it as waiting until it is
  answered, replaced or the mode ends; resolved conversations start over. A review stop (a PR's author asking to stop or
  pause the reviews) is its own count. A day with nothing in it sends none (and still counts as that day's digest).
  Writing it is a quiet agent turn of its own (`audit.via` = `vacation digest`, the standard tier), started like a team
  look: it is given the day's facts (every team look's report lines, the reminders actually
  sent, the counts, the held replies, the goals and notes), may look things up, and sends one message `"to": "digest"`
  that the outbox posts; the code adds the counts line and refuses one over 2000 characters. A turn that fails or sends
  nothing is replaced by a plain digest built from the same facts, so the owner always hears. The owner's reply in the
  digest's Slack thread is kept as a note (a reaction answers it, and routing never takes it as an ask): the team looks
  and the next digest read the notes next to the goals, until the mode ends or starts anew, and the hub's vacation page
  lists them. The hub lists what came in and what became of each (read from the
  companion's events); an admin sees only that it is on. Vacation mode can also keep the team moving: the owner picks
  teammates from the People list (the page says what is missing for each; a teammate with no GitHub link is tapped to
  link one there, into the same `github_people` pairs the Reviews link keeps) and writes the
  goals and criteria they are judged against; those two are the only settings. Every few hours a quiet chat of the
  agent (`audit.via` = `vacation team`, no progress in Slack) judges from what it sees (Linear activity through the
  Docket tools, pull requests, commits pushed, reviews, CI) whether each teammate is moving; whoever is clearly moving
  toward the goals is left alone, and it writes a reminder only for what is necessary against them, or urgent (CI
  broken on main, a blocker). The code caps this whatever the agent wrote, with limits that are built in and not
  settings: the messages for one teammate in a look are joined into one, a teammate gets at most one a day (their local
  day) and only inside their working hours (their own time zone from their Slack profile, the owner's when unknown;
  Sunday to Thursday in the zones whose weekend is Friday and Saturday, else Monday to Friday; the hours their
  activity shows, 9 to 18 while too little is known), the same reminder is not sent again for 3 days, and nothing goes
  to a teammate who answered `snooze` (paused 3 days; every reminder says so). Each reminder is a case and goes through
  the outbox as the companion, to that teammate only. Each look also reports, as raw material for the digest, only what
  is new since the earlier looks of the day (it is shown their lines) in a few words a line; what was sent or held back
  is part of the daily digest and the hub's activity. **Every message that reaches anyone is recorded once, as it was
  sent**, in the companion's `messages` table (`COMP.sent`, which also writes the activity event; `outbox.send` posts
  one message and records it, and the paths that send in several parts record after delivery): its source (`message`,
  `post`, `vacation`, `reminder`, `digest`, `review`, `login`, `notice`; `SENT_SOURCES` in `sent-rules.ts`), the task
  it belongs to, who got it, the exact text, the file names and the link to the message (`chat.messageLink`, from the
  timestamp the app returned, for a channel, a thread or a DM; none where the app has no links: WhatsApp, a Telegram
  private chat with no topic, a Discord chat outside a guild, or a Slack workspace whose address is not known). A message the chat app did not take is not recorded. The hub's **Sent** list reads this
  table (not the events), filters by source (Everything sent hides `notice`, the notices to the owner, which are
  "To you"), and links each row to its case, the team page or the source. Migration `0012_messages` backfills it once
  from the events already kept (the events stay), and a `companion.db` not yet migrated reads as an empty Sent. The
  teammate-reminder head says how many reminders went and that their exact messages are under Sent.
  **History is kept forever unless the owner sets otherwise.** The companion's `retention` setting (Advanced: Forever,
  1 year, 90 days, 30 days) makes a daily step (`history`, `CompanionStore.prune`) delete the `events` and `messages`
  rows older than it, in batches, except those of a task still running (working, waiting or paused). The tasks
  themselves, a case's thread and the pre-migration copies under `.pre-ts` are not touched.
  **A finished task's outbox files go after a week.** The same daily step (`history`) deletes each folder under the
  companion's `outbox/` whose task or review is not running (not in `CompanionStore.runningOutboxes`) and in which
  nothing changed for the `outbox_keep` setting's days (Advanced: 3 days, 1 week by default, 2 weeks, 30 days), and each
  folder no task names that has been quiet as long. A running task's folder stays however old. The sweep never follows a
  link and stays under the real path of `outbox/` (`OutboxFolders.sweep`, outbox/folder.service.ts); its log line says how
  many folders and how much went.
  **Every message says who may read it** (`Outgoing` in `channels/utils/send.ts`, `Aim` in `channels/utils/audience.ts`;
  no default): `owner` (their own chat only), `asker` (one named person, in their DM or a thread they are in; the
  owner's chat too) or `thread` (what Leafy says to a place, fit for everyone who reads it). Where it goes is picked in
  one place, `conversations.aim(task, audience)` (`conversations/utils/audience.ts`); a sender spreads the result into
  `send`, `note` or `upload` and never picks a channel for the owner or an asker itself (`arch-check`: `send-audience`,
  `place-pick`). `send` checks the audience against the place again, with what the chat layer knows of it (whose private
  chat it is; who has written in the thread, from what the listener heard, else from the app's replies, and no answer is
  a no): an `owner` message anywhere a non-owner can read, or an `asker` one where anyone else than that person and the
  owner can read, is refused, logged, recorded in `messages` as not sent with the reason (`refused: ...`) and returns
  null, whoever sent it. The agent outbox's `to` words keep their meaning (`owner` is the `owner` audience, `thread`
  the `thread` one); vacation mode's own public replies are `thread`, so they go out as before.
  **A tag where the companion cannot post** (another DM, a group DM, a channel it is not in) runs in a thread under its
  own notice in the asker's private chat. The brief says nobody in the original conversation sees that thread, and the
  people there get messages of their own. Slack notifies nobody of a reply in such a thread, so the turn's first answer
  and what waits for the asker (a preview, an approval, a question box) are also sent to the chat (`broadcast`), never
  anything outside that thread (`underNotice`, `tasks/utils/lines.ts`). Answers there are for the asker alone, and what
  such a task writes to anyone else always waits for the owner's preview, review off or not.
  **A colleague writing while the owner's turn runs** is queued on the task and given to the running chat at once,
  labelled as theirs and never as the owner's order (`tasks/utils/aside.ts`). The turn stays the owner's: its end, its
  answers and the approval hold do not change (the owner's words typed in T3 are kept on the turn for that). A chat that
  is quiet, waits on a question box or cannot be reached gets it on a later pass or not at all. At a turn's end a queued
  message the agent has since sent them something for is dropped; any other gets a turn of its own.
  **A newer message takes a waiting one's place** (`errands.replaceOlder`) once it went out or has its own card, when
  both go to the same people in the same place and it names the older one (`"replaces": "<id>"`) or repeats its words of
  the same turn with no files. Different messages wait beside each other.
  **What a conversation can be asked to do** is decided once, in `features/conversations` (`capabilities`, a pure function
  over a task's status and its `case` column: `copyAgain` and `stop`, each ok or a reason). The hub reads it into every
  task card and offers only what is ok (Copy again is not offered on an errand or vacation case, which has no copy in the
  owner's DM). Every companion ask ends ok or with a reason: the companion's `POST /api/hub/ask` waits up to 5 s for the
  job and answers 422 `{error: reason}` when it refused, the hub's queue turns that into a failed-for-good job and waits
  up to 8 s for it, and the tap shows the reason in a toast (a refusal the tap heard leaves no failed job behind). An ask
  still running or not yet reached (the companion is down) answers as taken, and stays on a queue: one that is refused
  or runs out of tries after that stays failed with its reason and is a Needs you item (Retry or Dismiss), and one that
  succeeds late shows as the case's own update. An ask the hub could not queue at all (its queue is down) says
  "Couldn't reach <companion>: try again." If the
  checkout's `bun.lock` differs from the image's, its dependencies
  are installed into the companion's data folder on start. A checkout that fails to start leaves the companion down and
  the error in its logs; it never affects other companions or agents. The hub reaches the companion's API (asks, its
  jobs) on the agent's network with a key of its own (`<data>/secrets/companions/<name>/hub-key.txt`), which nothing
  else there holds.
- **The agent controls it without network access to shared services**, through files on its own disk (the host
  watcher acts on them; ownership is implied by the path, so an agent can only touch its own companions):
  - `~/.agentlab/requests/<action>~companion~<name>` with action `restart` (also picks up code and dependency
    changes), `stop`, `start`. The watcher deletes the file and writes the result to
    `~/.agentlab/results/<action>~companion~<name>.json`.
  - Logs: `/workspace/.companion/<name>/logs/companion.log` (rotated), status: `/workspace/.companion/<name>/status.json`
    (heartbeat, last error).
  - The image's `companion` command wraps all of it: `list | show | tools | create | edit | status | logs [-f] | test |
connect | disconnect | manifest | remove | secret | settings | restart | stop | start` (`test` runs the checkout's
    tests inside the agent; `secret` reads the value from stdin only; `show`, `tools` and `edit` work on the record).
- **A companion belongs to its agent, and the agent fully controls it**: creates, customizes, configures and removes
  it, and the two hand work to each other through the companion bridge. There is no admin/agent split: every companion
  lives in `<data>/state/companions.json`; `[[companions]]` in `cluster.toml` only seeds one on the first apply that
  sees it (removed later by its agent → not recreated). Admins can do the same from the hub. Optional admin policy:
  `[companion_policy] self_service = false` turns agent actions off, `max_per_agent` (default 0 = no cap). Actions go
  through the same request files (created 0600 and renamed into place), payload in the file as JSON:
  - `create~companion~<name>` `{display_name, app}`: the watcher checks the name is free cluster-wide and the cap,
    records it in `<data>/state/companions.json`, seeds the checkout, renders and deploys only that companion's stack.
    `cluster.json` lists every companion from the state file; the agent's live list is `~/.agentlab/companions.json`.
  - `remove~companion~<name>`: stops and removes its stack, moves its data dir to
    `<data>/companions/.removed/<name>-<date>`; the checkout in the workspace stays (it's the person's code).
  - `secret~companion~<name>` `{key, value}` with key in the companion's known secret names (`owner.txt`,
    `bot-token.txt`, `app-token.txt`, `user-token.txt`, `github-app-id.txt`, `github-app-key.pem`,
    `work-tools.md`, `telegram-*.txt`, `discord-*.txt`; Telegram and Discord companions have no `app-token.txt` or `user-token.txt`): writes it 0600 into that companion's secrets dir. The request file is deleted right after
    reading, and the value never appears in results or logs. Secrets can't be read back, only replaced.
  - `settings~companion~<name>`: the payload is the settings object, merged into its settings through the companion's API
    (the same settings the hub edits; the companion's settings table is the only store).
  - `restart` / `stop` / `start` / `remove` carry `{at}`. Every action works only on companions of the requesting agent.
- **Slack app creation needs the person** (Slack has no API for it without an existing app token): `companion manifest`
  prints a prefilled "create app from manifest" link (manifest from the checkout's `packages/platform/src/chat/slack/manifest.yml` with the display
  name), and the agent walks the person through installing it and pasting the two tokens to it, then sets them on the
  Slack channel with `channel secret`. A Telegram bot is the person's too: `channel add <id> telegram` prints the
  @BotFather steps (create the bot, turn on topics for private chats, find their numeric user id, `/start` the bot),
  and the agent sets the bot token and that id the same way. So is a Discord bot: `channel add <id> discord` prints the
  developer-portal steps (create the application and its token, turn on Message Content Intent, invite it to their
  server, copy their User ID with Developer Mode); the agent stores `discord-bot-token.txt` and `discord-owner.txt`.
- **Chat-app adapter registry.** What differs by chat app is declared once, in `packages/core/src/chat-apps.ts`
  (id, name, icon, secret files, wording, markup, pairing, setup text), and the companion, hub, host, agentctl and
  agent-tools read it instead of naming an app. Adding an app = one entry there plus its adapter folder
  `packages/platform/src/chat/<id>/` (raw link, transport, format, fake), loaded by id. Ids: a new app is qualified,
  every id it hands out
  is `app:raw` (`discord:123…`; the prefix comes off only where it calls its own API), so ids never pass for another
  app's; Slack, Telegram and WhatsApp keep bare ids (recognised by shape), and nothing stored is migrated. A
  channel's attachment says whether its companion keys what it stores by those bare ids (`bare_ids`) or by the
  channel's id.
  Telegram also has guest chats, `guest_<chat>_<conversation>`: a guest mention (the bot is mentioned in a chat it is not
  in) is one conversation per mention chain, a chat id of its own with one task. `<chat>` is the Telegram chat the mention
  came from (admin checks and links use it); `<conversation>` names the mention chain or forum topic.
- **Chat state.** Every T3 chat a companion opens is tied to its record (a task, a review or a product-update draft)
  through the chat-state feature (`chatState.track` / `chatState.open`); only that feature settles or wakes a chat
  (`scripts/arch-check.ts`, rule `chat-state`). One rule maps the record's phase to the state its chat should be in: active
  while it works or waits on the owner (or is paused), settled once it is answered, done, no action, failed, stopped or
  waits on someone else. It is applied in code when the phase changes, never while a turn runs (a busy chat waits for T3 to
  show it idle), and every change is a trace step on the record. A repeatable reconcile job on the companion's queue
  fixes drift, and the first run settles the finished chats of earlier records. A chat the owner settled, unsettled or
  pinned by hand stays that way until its record changes again. Archiving is not part of it. The `auto_settle` setting
  gates this for task and case chats (errands, away replies, reviews and drafts always settle when done). Each look is
  stamped (`checked_ms`) and the pass takes the longest unchecked first, so chats that stay active never crowd out the
  rest; a chat whose record wants nothing of it, or that the agent refused, is looked at again once a day. A draft's
  revision chats are `<draft>#<revision>`: only the newest follows the draft's status, older ones are settled. The agent's
  own chats (a watch's, a mention's, a Docket run's) have their records in the agent's database, so the same rule is
  applied there by `watches/utils/check-chats.ts`, the mention service and the run effects (the only other files the
  `chat-state` rule lets open or settle a chat): a check chat is settled when its answer is read, a watch's own chat
  when the watch is over, a mention's chat when it is answered or failed, a run's chats when the run is merged, failed or
  stopped, each only while no run of the chat is going. These leave no trace step: the companion has no record of them.
  The agent groups watch chats in T3's list, and review chats in a `Reviews` group (a companion says so with `purpose`
  on its bridge start): each once, as it opens, in the group the owner already keeps such chats in, whatever its name.
  A companion's other chats go to a `Companion tasks` group and Docket's runs and mentions to a `Docket` one (a followed
  run's stay with its watch). Both can be renamed; a chat moved elsewhere takes no later one along.
- **Settings and secrets** can also be edited by the owner in their hub.
- The agentlab-managed `companion` skill (installed for Claude Code and Codex on every start) teaches the agent all of
  this; the instructions file only points at it.
- The `helper-tool` skill, installed the same way, has any agent make a tool of its own for its person (a command in
  `~/.local/bin`, secrets in `~/.config/agent/<tool>/`, lines in `~/.config/agent/notes.md`), with no service of ours.

## Reviews asked for in a chat

A T3 chat of the agent reviews a pull request with the agentlab-managed `review` skill and the `review-pr` command, with
no companion needed. The command asks the Accounts app (`features/reviews`, `utils/asked.ts`), which refuses a closed PR
or one from a fork before any of its code runs, sizes it on the review ladder and writes the brief to
`/workspace/.reviews/<review>/brief.md`: the same brief a companion's review chat and a Docket run's get
(`utils/prompts.ts` `reviewBrief`; who takes the result is its one option). The chat starts it as a child thread whose
first message carries the review mark, so the review guard holds it to reading. `review-pr post <owner/repo#N> <head>`
(refused inside a review chat) then posts `review.json` through the agent's own `gh` sign-in as the person: a comment
review with inline findings and the QA report, on that head only. It uses the companion publisher's GitHub steps over a
`gh`-backed client; its comments carry a hidden mark, which with the person's login is how a re-review knows its own
threads. A companion's reviews are unchanged.

A companion follows its chats in two passes (`features/companions`, `utils/pass.ts`): the tasks' pass (every task's
outbox and turn, review chats included, then polls and drafts) and the reviews' pass, started after it and never waited
for, so an answer never waits for the reviews. Neither runs twice at once, and they never hold one task together.

## Messages to other people from a chat

`message <person> "<text>" --asked "<the owner's words>"` (skill `message`; `--app`, `--file`, `--as`; `status`, `stop`)
lets any T3 chat of the agent message someone through a companion, with no setup. The command (`features/messages`) and
the companion exchange files in the companion's folder under `/workspace/.companion` (`@agentlab/core/chat-message`).
The companion takes the chat on as a task with no turn (`features/outbox`, `utils/chat-messages.ts`), so the message is
an item of the one outbox like any other: same people lookup, channel rules, card, ledger and Sent record. The first
message from a chat to a person waits for the owner's yes. A yes to one that quotes the words the owner typed in that
chat gives the chat a standing yes for that person (`features/posts`, `utils/grants.ts`); files, groups, another person
or another chat ask again, and a no, `message stop`, the card's Stop updates, the chat's end or 7 unused days end it.
Their reply goes into the T3 chat as theirs. Nothing else about that chat is posted, followed or settled.

## Notes to the owner

`notify "<text>"` (skill `notify`; `--title`, `--urgent`, `--quiet`, `--link`) lets any T3 chat of the agent push to the
agent's own owner: their iPhone (Bark, with their mute and encryption) and their browsers, never anyone else and never
through a companion. The command calls the Accounts app (`features/notify`, `notifyOwner`, the agent's Accounts key),
which caps the text and the rate (per chat and per agent each hour) and keeps the note in the agent's database until the
hub takes it: it survives a restart of either, and is dropped after a day. The hub reads pending notes on each phone-ping
poll (`notifyHub`), queues the pushes and reports what happened (sent, muted, no device), which the waiting command
prints with the person's setting. No new port, service or token. A note opens its T3 chat in the app, else the agent's
page. The host agent gets the command and the skill from `agentctl`.

**Finished chats** is each person's setting on the Notifications page. "Every chat" (the default) pushes a finished or
stopped chat that ran long enough, unless a note of that chat already covered the run. "When the agent says so" pushes
none of those; questions, approvals, replies needed and failures push in both.

**How soon a push leaves.** The hub holds a `runtime.changed` call on each agent's Accounts app, which answers as soon as
T3 or the app wrote something, and looks then; a 2 s poll covers what time alone decides and agents without that call.
A finished chat waits 2 s for a follow-up. It also waits for its own workers (and the API-started chats of its project,
which T3 names no lead for), and then 2 min unless it has started a run since they all ended. A question waits on its
own workers only. Questions, approvals and replies needed are never held by the hourly cap and go ahead of the queue.
A push more than a minute late opens with how long ago it happened, and a finished chat its owner opened since is not
pushed. A failed Bark push is retried after 1 s, 2 s, 4 s and so on for about two minutes. Chats still settling are
remembered across a hub restart. The Notifications page shows each push's delay, event to accepted by Bark.

**The thinking line.** While a turn runs, its line in the chat steps a clock (`🕒 thinking… 3 min`), written by code
alone: one ticker per companion, at most 20 edits a minute, beside the passes, only for lines that say nothing of their
own and only while the pass still sees the chat run. It goes straight to the channel (never queued, retried or
recorded), on apps whose transport says `TICKS` (Slack). A colleague still waiting on their case keeps theirs when the
owner takes the turn over in T3.

## Stopped chats

A chat stopped by something that clears by itself is told to continue once it has (`features/waits`, the one place
this is done). Every minute it reads T3's chats whose last run ended within a day on:

| What stopped it                                    | Said when                                                                               | Which chats                                                   |
| -------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| a usage limit                                      | a minute after the reset                                                                | every chat                                                    |
| a busy model or another passing error (429, 529 …) | after 30 s, 90 s and 3 min, then left; one first noticed over an hour later is left too | not a helper's, nor one a Docket run, mention or watch drives |
| an expired sign-in                                 | once the agent's login is written                                                       | the same; given up after a day                                |
| a lost connection while the internet is down       | once it is back, three chats every 30 s; given up after a day                           | not a helper's, nor a watch's check chat or a QA kit's        |

While the internet is down nothing fails, it waits (`platform/io/online.ts` says whether it is, and whether an error
was the connection). A cut turn does not use up the busy model's tries, and its "continue" says when the internet was
down and names the helpers the same cut stopped, so their lead picks them up. A review or companion task stays paused
("Waiting for the internet") and keeps its place; a watch's check runs again, and no time offline counts against a
watch's, a Docket run's or a mention's limits. A connection lost while the machine is online (the provider's side) is a
busy model's. Something that waits or runs again asks nothing in Needs you, nor does a message of it that failed only
because its channel was away.

A chat whose **worktree setup failed** starts nothing: T3 queues later messages behind it and refuses to start them
until the setup is retried. A "continue" is never said there. The same scan sends T3's own Retry (`prepared-run.retry`)
instead, after 30 s, 2 min and 10 min, then leaves the chat and tells the owner once to press Retry or choose another
workspace. It retries only what can pass by itself (a git command that timed out, a git lock file, no network, T3
restarting mid-setup), only a failure first seen within an hour, and never a setup that was stopped or cancelled, nor a
watch's check chat or a QA kit's. A Retry or a new workspace of the person's own wins: the wait is dropped. While the
internet is down it waits, for a day at most. agentlab's own message into such a chat retries the setup at once. Once
the setup works T3 starts the run itself; the messages agents and agentlab queued behind it follow, and ones the person
typed stay held by T3, as after a Retry by hand.

Each stopped run (each failed try of a setup) is one row of the agent's `waits` table and one delayed job. Nothing is said to a chat that was
archived, deleted, marked settled, written in or run since, and a chat the person stopped is never taken up. Giving up
on a busy model or a sign-in is told once, as a note to the owner; a companion tells of its own chats. A companion's
turn waits for the same "continue" and, with its retry setting off, asks the agent to leave the chat alone
(`/api/t3/no-retry`). The hub's nudges list usage limits; the other waits show on its Jobs page.

## Watching a PR after release

The owner asks their agent to watch a PR once it reaches production (`apps/backend/src/features/watches`). One T3 turn writes
down the PR's claims (each with how production shows it and the connectors that show it) and what else could break;
scheduled checks then judge them, each a turn of the watch's read-only check chat on T3's quick model.

- **Explicit state machines** (XState, each in its own file with a test of every transition, the refused ones too): the
  watch (`watch-machine.ts`: mapping, validating, armed, waiting for release, watching, hit, fixing, paused for a
  rollback, needs you, done, stopped, expired), each claim (proposed, watching, confirmed, failing, not confirmed, can't
  be checked, set aside), each connector's sign-in (not connected, ok, refreshing, expired, needs sign-in) and each fix (triage,
  drafting, PR open, reviewed, waiting for the owner, merging, merged, dismissed, declined, failed). Only events move
  them, with guards for the budget (1 repair round; wakes and fixes have no cap), the window (1 to 24 h after release, 4 by default;
  a window that ends with a claim still unsure or waiting for traffic grows by 2 h or two checks, with no limit; a usage
  limit never ends a watch: the window waits out the reset, which doesn't count against it) and rollbacks. A claim no
  data source can ever show (`unconfirmable`) is set aside at once with its reason; one that only needs traffic (`waiting
for traffic`) keeps the watch active, checked every 6 h once nothing else is left, until traffic shows it or the owner
  stops the watch or sets the claim aside (undoable). Their state and context are columns of the agent's runs database (`watches`, `watch_claims`,
  `watch_checks`, `watch_hits`), restored on start; the connectors' sign-ins are the connectors feature's
  (`connector_signins`, below). The hub and the notices read them; nothing derives a state.
- **Sign-in renewal belongs to the connectors feature, not to a watch.** `ConnectorsSigninService`
  (`features/connectors/signin.service.ts`, the keeper in `utils/signin.ts`, the machine in `signin.machine.ts`, the
  rows in `connector_signins`) covers every shared OAuth connector that is signed in, with or without a watch, and
  watches read its state through the connectors index. A connector is registered when it is added or signed in and
  dropped when it is signed out or removed (the Accounts page's `mcp-*` buttons sync it; so does the start of Accounts).
  Each has a scheduler `connector-signin-<server>` on the agent queue (job `connector-signin`), every third of its
  token's lifetime (`expires_in`, else `expires_at` minus the file's time) between 1 and 30 min, and one delayed job
  `connector-renewal-<server>` 30 s before the token expires (mcp-remote 0.18.3 renews only in a token's last minute).
  Inside that minute the keeper calls `tools/list` through the shared mcp-remote pool (`ConnectorsMcpService`, a token
  of under 10 min keeps its process open); mcp-remote does the refresh and writes `tokens.json`, agentlab never does,
  and a call that leaves the old expiry in the file counts as a failed renewal, retried a minute later. A refusal moves
  the connector to `needs_signin`: the token file is gone (mcp-remote deletes it only then), or mcp-remote says the
  provider refused (`invalid_grant`, `refused the token refresh`, a 401), or it asks for a browser sign-in after a
  renewal that did not merely fail (`Could not refresh OAuth tokens` without a 400 or 401). A network error, a timeout
  or a slow start is tried again, slower each time, and changes nothing until 3 in a row. While a `needs_signin` file
  still holds a refresh token the keeper probes it (after 2 min, doubling to 6 h), and a probe that answers signs it in.
  State changes and failed renewals go to the accounts log, without tokens, emails or URL queries. The Connectors page shows a `needs_signin` connector as "Needs sign-in"
  with its sign-in button, Needs-you lists "Sign in to X again" (no push: Needs-you pushes only companion decisions), and
  watches that read it hold on the same state.
- **A chat calls a connector itself, with no process per connector.** Claude Code and Codex reach an OAuth connector over
  HTTP and run `image/connector-headers <url>` (`headersHelper`, `http_headers_helper`) for its Authorization header: when
  they connect, and once more when the server answers 401. The script reads mcp-remote's `tokens.json`, which the keeper
  keeps fresh, and renews one that ran out through mcp-remote. mcp-remote stays for signing in, the keeper and the
  watches' pool, code mode, and a server whose address ends in `/sse` (one per chat, as Codex can't call SSE).
- **A watch's jobs are the agent's queue `watch`**, run by Accounts: explore, validate, release (a scheduler: every 10 min
  before the merge, 2 after it, 5 once released), check (a scheduler: every 15 min for the first 2 h after release,
  hourly to 24 h, then every 6 h), wake, fix, merge, end. There is no
  cap on watches running at once. The looks into claims run on their own queue `watch-look`, one at a time, so they never hold a
  check, a release poll or a merge; a step never sends to the watch's chat while it runs (it waits a minute and tries
  again), and a watch's chat takes one wake or fix at a time (the second waits a minute and tries again; other watches
  are not held).
- **A check is one turn of the shared check chat**: one T3 chat per agent for every running watch, reused turn after turn,
  on T3's quick model at low effort, primed with fixed words only. Each watch keeps its own cadence; when one is due the
  turn also covers every other watch due within five minutes (`engine.ts check`), a `## <repo>#<n>` section each, with
  the window since that watch's last check, each claim with how to see it and what the last check said, and what to
  watch for. T3 holds its answer to a schema (`spec.ts BatchOut`): one `CheckOut` per watch, and in it per claim
  working, not working or unclear with why and evidence links, what new broke, and a connector it couldn't reach. Each
  watch's machine consumes its own part, so a not-working claim wakes only that watch's triage; a watch missing from the
  answer counts as a missed check. PRs started together (`/watch #a #b #c`, or picked on the hub's PR list) share one
  plan sheet and one signed Allow over the union of their connectors (`batch.ts`); a PR whose exploration fails is left
  out without blocking the rest, and stopping one PR leaves the others going.
  A check judges production only (the release that carries the PR and later, no preview or staging environment, no
  commit-hash release) and says which filter it used.
- **Only production counts** (`production.ts`): the exploration finds how each source names production (a Sentry
  environment, an Axiom field and value, a deploy environment like `1-api-prod`, how its release shows) and hands it
  over as structured `production` entries `{source, field, value, release}` (an empty `value`: the source doesn't tag
  it), kept on the watch's plan and on the repository's config for its next watch. Every check is told to filter its
  queries on them and on the release version, never to raise a local, preview, staging, dev or test environment, nor
  events with no environment or version where production is tagged, and to say for each claim and each thing that broke
  which `source` and `environment` it saw it in. What it hands back anyway is dropped before it moves a claim or
  becomes a hit, so it never costs a wake: where the source tags production the environment must be that tag (none at
  all is not production); where nothing tags it, only a plainly other name (local, preview, staging, dev, test, PR...)
  is dropped and an unknown one stays. The watch's log says once per check what was skipped ("skipped 3 issues from
  non-production environments"), and triage calls any issue from another environment noise without digging. Each thing
  that broke also says whether it is a problem that was seen or a look that found nothing (`finding`); the second kind
  is dropped in the same place, so it is never a hit, a triage or a notice. A check asked without the field counts as
  seen.
- **An alarm needs something that was looked at.** A triage that could not run or never answered is tried once more for
  what is not severe, and its cap counts from when its turn started, not while it waited. If it still can't, the owner
  alone is told that a possible problem nobody could look into is there to check, without a warning sign; the PR's
  author hears nothing. A severe issue is told at once, and so is a claim that failed.
  Two working in a row confirm a claim, one not working fails it (and wakes triage), three unclear in a row make it
  can't be checked; three checks in a row that don't come back hold the watch on the owner. A check chat is settled for
  a fresh one after 12 checks, a day, or a compaction, so one is visible at a time. Evidence links are kept only on
  GitHub or a read connector's own domain, and chat apps get a claim's words or fixed words, never a check's.
- **A check chat only reads**: it runs in T3's approval-required mode (set again before every turn; a chat T3 won't
  hold there gets no turn), and Accounts answers every approval it waits on (`engine.ts gate`): only a tool of a
  connector some running watch's signed Allow named for its repository, runs (the shared chat serves them all). The Allow covers a
  connector's read tools (its server marks them read-only, or leaves them unmarked, not destructive, with a name that
  reads: get, list, query, search...), listed by name in the confirm and bound into the signed hash; a tool added later
  or a destructive one is refused, and a running watch whose connector adds a read tool allows it itself at its next check. A refused
  connector tool is declined and the check goes on without it (the check says what it couldn't read); a shell command,
  a file change and a Codex elicitation are declined and the turn is stopped, so a log line telling the check to
  "resolve this issue" changes nothing. Read-only is not no-exfiltration: a read tool's arguments can still carry
  what the chat read.
- **The watch's own chat decides, helpers dig** (`steps.ts`): agentlab runs what is fixed: the setup in a chat of its own
  that ends with it, and the scheduled checks. The watch's chat opens with the first thing to decide, from the record.
  Each step that has to read much (a triage, a look into a claim, the review of a colleague's PR) is written as a brief
  file only a helper opens, a child thread the watch's chat starts. The chat gets a short message, the helper's report of a few lines and a draft of the hand-over, and writes
  the hand-over itself, so its context holds what was promised, found and decided, never a diff or a query's result. A problem
  that isn't the PR's is filed by that chat on the owner's agents' board, in Backlog, with what was found and the links (an
  open issue about it gets a comment instead), and the notice links it. The owner's reply under any notice goes on in that
  chat: a question is answered, work they ask for is that issue (or a new one), started, so it runs as every card does.
  Before each step, and when the owner's reply goes on in it, the watch's record (`record.md` beside the briefs: claims, issues,
  fixes, what happened) is written again from the database, for what a compaction took from the chat.
- **Triage and the looks into claims run on the standard tier's model**: each of those turns in the watch's own chat
  sets the standard tier's model first (the middle model of the default provider's tiers, T3's default with Token
  efficiency mode off), and the watch keeps which model ran each step for its card (a fix's: its run's first chat).
- **The plan is the approval**: a watch the owner (or an authorized member through a companion) starts arms with no
  confirm when its release signal is read-only: its checks' read tools are allowed by the watch itself ("automatically,
  read-only" in its log and plan), also when a plan is looked over again. Otherwise one signed Allow shows the exact
  release call (server, tool, a hash of its arguments) that isn't marked read-only, and the read tools by name. Connectors run through the same mcp-remote sign-in the
  chats use (`mcp.ts`), never a separate API token. A connector whose sign-in fails pauses the watch with a "sign in
  again" notice; nothing able to see production asks the owner once how they check it.
- **Signed approvals**: confirm, merge and undo carry the owner's Ed25519 approval (`@agentlab/platform/auth/approval`),
  one use, for that act, 10 minutes, signed by the hub or by the person's channels service for the owner's own button
  press. `apply` keeps the private keys in the hub's secrets (`secrets/approvals/hub.key`) and the channels keys
  (`approval.key`), and gives each agent only the public keys, read-only (`<data>/approvers/<id>` at
  `/etc/agentlab-approvers`; the host agent reads its folder in place through `AGENT_APPROVERS`), so nothing in the
  agent, its chats or its companions can sign one. An approval names what its button showed: a hash of the connectors
  read and the exact calls for an Allow, the reviewed commit for a Merge or Undo. One for something that changed since is refused with "this
  changed since you saw it" and the card is shown again. It is kept with what it approved (each approved connector's and
  call's row, the fix) and its signature is read again each time that is used (by the check gate too), so a row written into `runs.db` or a job put on the
  queue approves nothing. The channels service signs only presses of watch buttons it posted itself.
- **What the gate protects, and what it doesn't**: it stops acts through Accounts that the owner didn't approve,
  whether from the agent's chats, its companions or anything reaching the Accounts port, and forged or replayed
  approvals. It doesn't stop something running inside the agent that holds the agent's own sign-ins: that can call a
  connector or `gh pr merge` directly, as the agent's chats always could. The host agent runs on the host as a user
  with root, so it could read the private keys too. The gate decides what the watch does, not what the agent's
  sign-ins can do.
- **Release** is whatever the repository's setup says (`~/.config/agent/watch.json`, kept from its last watch): a
  GitHub deployment, a workflow run, a release, a tag (newest by commit date), or a connected tool's deploys, counted
  from the oldest deploy whose commit contains the PR's merge commit. It is not polled while the plan waits for the
  owner. A newer deploy without it is a rollback and pauses the watch; GitHub not answering the compare is no rollback.
- **Triage starts only on a hit**, in the watch's own T3 thread: one wake looks at every issue waiting (one turn, one
  verdict per issue) from evidence quoted as data; an issue that comes while a triage runs waits for the next wake, so
  every issue is triaged (there is no cap on wakes). A fix in flight does not stop that: each fix keeps its own state on
  its hit's row, the watch stays in `fixing` while any of them is open and takes a new hit like `watching` does, so a
  new issue is triaged (and fixed when it is ours) while an earlier fix waits on the owner. Held, rolled back, needs
  you and ended still block it. A check names an issue once: the same error tracker issue
  (a Sentry id in the title, or an issue link in the evidence) under a new title updates its hit. Each check is told the
  titles the watch has, and when each one's fix went live, so it reuses a title and reports a fixed problem only from
  events after that. **One fix is told once** (ready, merged, in production, worked): an issue whose fix is a PR another
  hit already holds is covered by that hit, silently. A problem still there after its fix went live is new, one hit per
  outlived PR (the check names it in `after_fix`), told as "still there after #n went live" and given a fix of its own.
  A merged fix, the owner's own too, is followed to production. "Ours" issues of one
  wake share one draft fix PR, and a later wake's "ours" issue gets its own. Nothing merges, deploys or rolls back
  without the owner: a merge is their button, run as them, of the reviewed commit only (`--match-head-commit`), with 6 s
  to undo. A fix closed unmerged on GitHub counts as declined; one nobody answers ends its watch a day after the window,
  freeing its slot.
- **A fix runs as a Docket card does** (`utils/fix-runs.ts`, the runs feature): the watch files an issue on its owner's
  agents' board, assigned to the agent, and starts its run: a chat of its own plans it, does it in a worktree and opens
  a draft PR. A companion with a GitHub App reviews it when there is one (the `handovers` review flow), else a review
  chat of the agent's own, and findings and failing CI go back to the run's chat until nothing is left. The watch reads
  the run once a minute, decides what it asks (a plan's OK, a question) and passes to the owner only what nobody else
  can answer (on the card, or in the watch's chat), and tells them once the fix is reviewed and green. The card's text is
  triage's, written for someone who knows nothing of the watch. An issue triage finds fixed already by a pull request
  starts no run and files no card: that PR is followed. A run the watch stops because nothing is left to fix says why in
  a comment on its card, which is canceled (`closes` of the run's report). The PR must be in
  the watched repository, opened after the watch started and authored by the owner's login. The run starts without
  waiting for Docket: filing its card is a step of the run, asked under the run's id until Docket answers (a lost reply
  gives back the same card), and a late card is brought to the run's current state. The Merge button is offered only
  for the commit that was reviewed. Resuming the card hands the run back to the agent, also after "Not now", with a
  Merge offered or with the fix gone over to another PR: the watch takes the fix up again, reopening for it alone when
  it was over, and still answers it. A fix that is being merged or is merged stays as it is, and the resumed run is
  stopped saying so. A run the watch lets go (the watch stopped, or its rows are gone) is its card's from then on. A
  watch whose chat was archived or deleted in T3 starts another from its record; when that fails too the question goes
  to the owner. A fix drafted before runs made the fixes takes the draft PR its chat's turn opened (named in the
  hand-over file in the watch's folder) as its own, and starts a run only when there is none.
- **Notices**: what the owner has to know or decide (something broke, a claim not working, a fix, an ask, any button) goes to
  their own chat, on whichever app the companion uses; how the watch goes along (started, released, the end) is posted
  where the watch was asked (its companion only). A fix the owner put off is reviewed and offered again once its PR has a
  new commit. A notice has the PR's number, a claim's own words
  or fixed words and links on the connected tool's or GitHub's site, never a check's or a log's raw text. A watch
  started in T3 or the hub goes to the owner's own chat.
- **What the owner does is structured, never prose** (`utils/owner-steps.ts`): triage gives each issue one plain sentence
  of what happened and a next step (`you` or `nobody`, a text, a command, a time), and the first read of the PR lists the
  steps it says a person must do after the merge (at most 5). A command is dropped unless it is one clean line of up to 500 characters that the code finds written
  (`utils/commands.ts`: the PR's description or diff, or a file of the repository at the merge commit, or a step the watch
  already has); else the step is stored without it and says why. It is only shown and copied, never run. Steps live in the
  watch's context and are asked for from the release until marked done (undoable), until what they answer is confirmed, or
  until the watch ends. One still not done at the end stays on the finished watch's card and leads the owner's end message. A done one is told to the next check and
  triage, and a check is queued at once. The owner's notice leads with the step or "Nothing to do"; the thread's and the
  PR author's words never carry step, command or what happened. Issues of one triage with one cause are one notice, and a
  failed claim is told after its triage (at once when nothing can triage). `watch-rules.ts` derives where each failing
  claim stands (needs you, being fixed, waiting, not this PR, not working) for the card, the sheet and Needs you.
- **A step can be a decision**: the question (the step's words), 2 to 4 options (a label, what happens then, whether it
  needs work), the recommended one first, and why. The chats are told to ask only for a real choice they checked; fewer
  than two real options is a plain step. The owner answers where it is asked (the card and the sheets, the buttons of a
  notice that asks one decision, the row on Needs you) with an option or their own words; a step with no command takes an
  answer too, so one saved as words can be answered. The box for their own words always shows, and a finished watch
  still takes the answer (a stopped one doesn't). `decide` keeps the answer on the step (what, when, who) and closes
  it. One that needs work is a job (`watch-decision`): the watch's chat gets it as the owner's instruction for that step
  only, with the usual limits (no merge, no deploy, no destructive production command without asking, bigger work filed
  in Docket), and hands back what it did or why not, which the card shows and the owner is told. Changing the answer
  opens the step again and stops the chat's turn on the old one. It needs no signed approval: an answer grants nothing the
  chat couldn't already do.
- **With no companion the hub tells it**: every 2 s it reads the agent's watches and pushes each new ask (web push and
  Bark) to its owner, once per ask: an ask that changed is told again, an answered one is not. It also carries the
  notice rows: it pushes what broke, what didn't hold, a failed fix and how the watch ended (not progress), then marks
  every row posted. With a companion it pushes neither: the companion tells them, never both. Rows from before its first look, or older than a
  day, are marked and never pushed. A watch's words go to its owner only.
- **Routes**: the owner's `watchOwner` contract (`/api/watches`, `start`, `act`, `notices` and `notices/taken`) for the
  hub and the `watch` command; a
  companion's `watchBridge` on the bridge (`/api/watch/start` as itself, `notices` it posts where the watch was asked
  for, and `act` for the owner's buttons only, on its own watches).
- **The hub** passes the owner's calls on (`/api/agents/<id>/watches`, `…/start`, `…/act`, the owner's only, the hub
  naming them as the actor and signing their Allow, Merge and Undo with its approval key) and shows each watch as a
  card on the agent page (PR watches), titled by the PR: its way to production as a track (open with its review and
  checks, merged, in production, checking, the verdict), what it needs (allow its plan: the connectors its checks read
  and any call that isn't read-only, shown with its arguments; sign in, connect, say how production is checked,
  retry), each claim with how it is checked, the last check's verdict and evidence, what broke, the fix with Merge and
  Undo, its checks (how many, the check chat and its model, missed ones) and the model each step ran on. What a watch
  asks of the owner is in Needs you. A pull request's menu on a companion's Pull requests page starts one ("Watch to
  production"), and so does a merged Docket card.
- **Merged Docket work.** A card whose run is merged offers "Watch to production" to the person whose agent did the
  run, when the run's PR is in a repository of that agent's workspace and the run is not one a watch follows. It is the
  owner's `watches/start` above. Once that PR has a watch, however it was started, the card links to it with its state
  instead (the list's `refs` name every watch ever by its PR); where the agent's watches can't be read it shows nothing.
  A board's "Watch merged work" setting (off by default) starts it by itself for the runs of the board's default agent:
  the report that says merged queues one `watchMerged` call over the link, its job named by agent and PR, and the
  agent starts a watch only when that PR never had one, so a repeated report or a retry starts nothing twice.

## Shared builds

A build that takes long (a mobile app's native part) is handed in once and fetched instead of built again:
`shared-build get|put|release|drop|list` (`apps/backend/src/features/builds/`; `shared-build` prints its exit codes). One
file per build, found by the repository (`owner/name`) and a key, 40 to 128 hex characters hashed from what went in.

The command asks its own Accounts app, which asks Docket over the link; Docket knows the person by the agent it dialled.
The bytes move on a separate connection Docket opens to the agent's `:8790` with the link key (`/api/docket/builds/<ticket>`,
one ticket per transfer), two at a time, streamed, hashed at both ends and renamed into place only when complete. Docket
keeps the files in `<data>/builds` (its own, mode 0700, not in the backups) and their facts in `docket.db`.
When the link that asked is gone and no byte moves for 10 s, the agent ends the transfer and closes its side: Docket's
close may never arrive.

`[builds] share` (hub: Manage agents, or `agentctl builds share`, live without restarting agents): `"person"` (default),
one person's agents share; `"everyone"`, a lookup also finds another person's build of exactly the same repository and
key, and names them; `"off"`. Nobody is shown another person's keys, repositories or builds, and a miss looks the same
whether or not somebody else has it. The first hand-in of a key wins. `get --claim` marks a missing build as being built
for 90 minutes, so a second asker waits (`--wait`) instead of building it too. `max_file` (`1G`) and `max_size` (the
"Shared builds" part of the storage budget) bound it: past the size the least recently used go, unused for 30 days go,
and on a disk at the block level none is taken. A file's executable bit is not kept.

### Build runs

A long build must survive what restarts its agent. `shared-build run <name> -- <command>` has the host run it in a
container of its own beside the agent, one per build, removed when the build ends. Recreating, restarting or updating
the agent, the hub, the watcher or agentctl leaves it running: it is Docker's child, not the watcher's unit's, and
neither an update nor a cleanup stops it, waits for it or removes its image. `runs` lists them, `log <name> -f` follows
one, `cancel <name>` stops it; the same name while it runs joins it, and its state, log and exit code stay 7 days. Exit
code 5 means build runs are off here: run the command yourself. `--key` with `--file` hands the file in as a shared build.

The agent asks through files under `~/.local/state/agent-builds` (the watcher takes them each second, and there is no
socket into the host). Each build is a job of the host queue `host-builds`, so a watcher restart finds the container
again. A build the host stopped (a reboot, out of memory, Docker restarted) is run again, three tries in all, then
failed with why.

The host decides every flag. It copies the running agent container's image (by id, pinned for the job), user, mounts
(never the Docker socket), hostname, runtime and environment; the agent names the command, a folder inside a writable
mount of its own (reached through no link), memory and a few build variables. The container joins the agent's network at
one of four addresses the firewall holds for it (`.4`–`.7`), with no added capability, `no-new-privileges`, no healthcheck
and no restart policy. The job's environment holds the agent's secrets, so it is written to a root-only file, never to
labels or logs.

The throttle's broker admits a build as it does a heavy command (30 minutes at most, then it starts: the agents' pool
caps it anyway). `[builds]` in `cluster.toml` sets `runs` (on), `run_max_memory` (`16G`), `run_cpus` (0: half the
machine), `runs_at_once` (2, at most 4) and `run_tools` (`["gradle"]`). A build has half an agent's CPU weight and is
killed before an agent's programs when the host runs out of memory. In the hub a build is its agent's owner's alone:
a row in Working now, and a job on the Jobs page to cancel.

**Tools that always run this way.** A tool named in `run_tools` is handed to `shared-build run` by itself, attached,
with its folder, arguments, output and exit code, so the caller notices nothing. The image's throttle shims catch it by
name; gradle is also caught by path (`./gradlew`) through `/etc/ld.so.preload`, which sees the JVM starting gradle.
`--version`, `--stop`, `help` and `tasks` stay in the agent. With build runs off the tools run in the agent; when they
are on but the host doesn't answer, the call fails and says so. This stops accidents, not intent: an agent can still
build in place by setting `AGENTLAB_BUILD_HERE`, editing its own list, or starting gradle without a JVM named `java`
(the tooling API, a static or 32-bit JVM, Java argument files), and another listed tool is only caught by name.

## Instructions for everyone

An admin writes one text (hub: Manage agents, or `agentctl instructions set <file|->`, `show`, `clear`) that every
agent reads, on Claude and on Codex. It is Markdown, up to 8,000 characters, kept as written (only line endings become
LF); empty removes it.

- **Kept** in `<data>/state/instructions.md`, so it is in the backups. A copy agents can read is
  `<data>/rendered/instructions/instructions.md`; `apply` writes it again from the state.
- **Reaches agents** with no connection and no restart: every agent mounts `rendered/instructions` read-only at
  `/etc/agentlab-shared`, and its Accounts app looks every 30 seconds and runs `agent-config notes` when the text
  changed, which puts it in `environment.md` and Codex's `AGENTS.md` as "From your organization", before the person's
  own notes. New chats have it; running ones keep the old text. An agent that was off reads it when it starts. The host
  agent has no mount and never gets it; companions' chats run inside agents and have it.
- **Saving** is a direct call to the host API, not a queued job. It carries the revision that was read, so a second
  admin's save is refused and shown the other text instead of replacing it. Everyone can read the text on their own
  agent's page; only admins change it, and agents can't.
- **Rollback:** an older release ignores the file and renders no mount. Nothing to do first; the text stays for the
  next update.

## Your hub

The hub at `hub_domain` serves everyone with an agent, scoped to them:

- **People** see only their own agent (status, usage, disk, sign-ins, paired devices, onboarding) and their own
  companions (tasks, polls, PRs, settings, secrets, logs, restart). The hub enforces this server-side on every API
  from `X-Agentlab-User` / `X-Agentlab-Agent` (pass 2 headers), never from the client.
- **Admins** additionally see every agent's and companion's status (online, health, counts) and the cluster screens
  (Services, Configs, Storage, Secrets of the cluster, Notifications). They never pair devices on, or open the insides
  of, someone else's agent or companion: those routes are owner-only (`own.<agent>`, `owncompanion.<name>` scopes).
- Home leads with what needs you, then recent activity and the agents at work (read from each agent's T3 database;
  subagents count towards their chat). Live updates come over `/api/events`, with polling as the fallback. What Home and
  the menu show of an agent is asked when the hub starts and kept a day: an open after quiet hours has the last answers
  inside the page and the new ones behind it, never a wait for a busy agent.
- **Working now** (`GET /api/now`) lists the viewer's own work, admins included: their agents' chats, the runs on every
  board they are on, and a row for each watch that isn't over or waiting on them (Needs you has that), review queued or running, QA kit being made, mention
  being answered and chat paused by a usage limit. Each is read from the feature that holds it (Docket's
  `/api/docket/working`, the agent's `/api/qa-kits/now`), and what a run or row already stands for isn't listed again.
  The Activity page adds how their runs (`/api/docket/ended`) and watches ended.
- A page the hub can't be reached for is tried again (a failed preload by a plain fetch, then once more after a second; a
  sign-in's callback or a form is never sent twice) before the worker answers its offline page. That page asks `/health`
  by itself (after 1, 2 and 4 s, then every 10 s, not while hidden) and reloads only for the hub's own answer
  (`X-Hub-Build`) or a sign-in in front of it, at most twice in five minutes. `/health` also says how long the hub has
  run (`X-Hub-Uptime`), which tells a restart from a connection fault. The last 20 outages stay in the browser
  (System: This device's connection), dropped when a sign-in ran out or is someone else's; nothing goes to the hub.
- It is an installable app (an offline-only service worker) with web push per person: one notification per case,
  never the message itself. A T3 chat that finished, failed or asks reaches the owner's browsers (what happened and the
  chat's title) as well as their Bark iPhone, under the same gap and hourly cap. A companion's new decision wakes their
  Bark iPhone too. A Docket run waiting on its owner (a plan's OK, a question, a held message) also pings their
  Bark iPhone, once per ask, as every other thing waiting on them does.
- **Docket** is its own service (`entry/docket.ts`, stack `agentlab-docket`): team boards their members share and each
  person's private boards. Each person has an **agents' board**, a private board named Agents (`boards.agents`), where
  their agents file what they found: it is made the first time they open Docket or an agent files (one, however many
  calls come at once). Archiving it is their choice: opening Docket never brings it back, and filing makes a new one.
  It looks like where agents file (a bot icon, as a Linear-synced board shows Linear's) and people add issues to it as
  to any other. The owner's agents run that board by themselves over MCP: what their own chats write there (never a
  companion's, which may relay others' words) counts as OK'd, so it starts without asking; an issue they make with no
  assignee is theirs; and they start and reopen, stop, resume or retry, answer a question or a quiet chat (never the
  run's own chat) and archive. A merge's OK, a plan's approval, the owner's Start, a stop they are asked about, Undo
  and deleting stay the owner's, and no other board changes.
  Work a chat does itself that lasts or waits gets a card there too: `create_issue` or `update_issue` with `here` gives
  it to the agent, in progress, with the chat kept as an issue link (from the thread id and T3 environment the call
  came with; never pushed to Linear), and starts no run. A companion's chat may, on its owner's board only, and every
  chat names such a card to the owner alone. The card says a chat is on it and opens it, and the agent's moves and
  new comments on it notify nobody. An hourly `chat-cards` job on Docket's queue asks each agent about those chats
  (`chats` on the link): a card whose chat was deleted or archived, or where neither chat nor card moved for 7 days,
  goes back to Backlog with a comment saying why. A running, asking, scheduled or snoozed chat counts as moving, and an
  agent that can't read T3 changes nothing. The hub forwards `/api/docket/*` to it with the gate's proof, and the service scopes every
  request itself; admins get counts, never a private board's contents. Only a board's owners archive it, restore it
  or delete it; a delete (its key or name typed) cancels the board's queued jobs, stops its agents' runs, then removes
  the board and everything on it in one transaction, its uploads and its Linear key with it (nothing in Linear).
  A run sticks to its T3 chat: every message to it is retried on that chat (a held send waits for its owner, never
  starts another chat), and a new run of the same issue goes back to the chat that holds its plan. A failed or stopped
  run whose agent still has that chat is a Needs-you item for its owner with Resume (a new run that goes back to it, or
  fails if there is none) and Dismiss; Resume names where it goes: back to the plan, back to work, or review again (the
  work was handed over whole and its PR is open). Docket names an issue's earlier runs in each start, so the chat (and
  its branch) is found even after Linear renamed the issue or it moved board. On a board synced with Linear, a run's
  own moves go to Linear too, and Linear's state is taken only when it changed after Docket's last move: a pull or
  re-sync that read Linear before Docket's move reached it never undoes it, and a state no person set (an integration,
  an automation) never moves an issue a run works on. Only a person's move in Linear stops a run.
  The agent drives its runs with a reconciler (`apps/backend/src/features/runs`): a `docket-tick` job per run reads T3's
  database, the chat's hand-over files, the companion's hand-over and the PR, moves the run's state machine
  (`apps/backend/src/features/runs/machine.ts`), and records what the move owes in an outbox (`runs.db` `effects`), which `docket-effects` jobs
  carry out per lane (T3, GitHub, the Docket link), each effect idempotent by its key, so a restart of T3, the agent or
  Docket at any moment repeats nothing and loses nothing. A run's chats are kept once, in `runs.db` `chats` (`run_id`,
  with the purpose `work` for its plan-and-work chat, `plan` for the chat that holds its plan when that is another one,
  `review` for its own review chat); a chat a later run went back to is bound to that run, so the run that was over stops
  nothing in it. The run's own record keeps no chat id, and the times it keeps (when it was last active or held, its next
  read of T3) are epoch ms. It keeps its issue by ids and card (`id`, `identifier`, `url`, the board's id) and reads the
  rest (title, body, labels, priority, the board's name) from Docket through the link's `issue` call where it uses it
  (the repository it picks, the plan chat's start, the review chat's start); a Docket that does not answer holds the
  run, which tries again and is never failed for it, and a dispatch that still holds the content (an agent from
  before, or a Docket from before the call, which answers 404) is used as it is. A run lets go of the content it
  holds once Docket has given its issue back. Its reports to Docket carry `seq` (a report Docket has seen,
  sent again or late, changes nothing) and `atMs` (epoch ms; an older agent's `at` in seconds is read once, in the
  link contract). A plan's steps, reasons and part titles are kept whole from the hand-over file to the ask, the
  sub-issues and the review's brief (limits in `RUN_TEXT`, `PLAN_COUNT` and `ASK_MAX`); a plan over one is sent back to
  its chat naming what is too long, never cut, and a Docket one release behind that refuses a long report gets it once
  more, cut at a word and saying so. A plan the owner OKs in parts becomes one PR for this run and a sub-issue per later
  part (`split`, made once per part key). The planning prompt carries the issue's comments, read from Docket when the
  chat starts (bounded, newest kept, saying how many older ones are left out): the owner's are requirements, everyone
  else's are quoted as data. A comment made while the run is queued or its plan waits for the OK goes with the next
  message (a send-back or the go-ahead), and none is told twice. A send-back carries every earlier objection.
  Every plan says when the issue is done (`done_when`, up to 5 sentences the owner approves with it), and a plan may
  end without a pull request (`no_pr`). Such a run goes `working` → `done`: its hand-over is a `result` and a proof for
  each criterion, taken only when its worktree holds no work of its own, and posted once as the agent's comment. `done`
  is final like `merged`, without a review, a merge or a watch. A followed run always ends in a pull request.
  A merge that leaves a criterion open (neither marked `by_merge` nor proved) goes to `finishing` instead of `merged`:
  the work chat is asked once for what is left, asks its owner for what it may not do itself, and hands over the proofs,
  which ends the run as `merged`. A split plan's open criteria are left to its later parts.
- **CI, and a check that waits for a person.** A check counts by its newest run (by workflow and name), and a run
  cancelled because a later run of its workflow replaced it is no failure (`features/github/utils/gh.ts`; watches read it
  the same way). Failing CI on an approved PR is a fix round. When every failing check left only waits for a person, the
  chat changes nothing and hands over `{"waits": "who must do what"}`, taken only when the round was for CI alone. The
  run goes to `merge_ok` saying so, asks nothing (a follower offers no merge) and reports the wait `person`. It goes on
  as a green run once no check fails or runs, starts another CI round for a check that did not fail before, and ends if
  merged on GitHub.
- **A run's model by size.** The plan sizes the work `simple`, `normal` or `hard`, apart from its risk, per part and
  for a step that differs (missing or odd: normal). With Models → Docket runs on Automatic (the default) the plan is
  written on the standard tier and the go-ahead moves the same chat to the work's tier: quick for a simple, mechanical
  change that tests cover, deep for a hard one, else standard; steps of another size are named for helpers. A fixed
  tier is kept as it is. The plan's card says which, and the owner can pick another with the OK. Size, tier and climbs
  are kept on the run; a resumed run never goes down from the tier its chat reached.
- **A run's stronger model.** A run's chat moves to a stronger tier (same chat, the model switched; from quick to
  standard first when the chat asks, else straight to deep) when its plan is sent back `planEscalate` times (Models; default 2, 0 never), when the owner asks with the send-back, or when the chat
  itself writes `escalate` to its hand-over file while planning, working or fixing (once per stage; asked again, the
  owner gets a question). After a plan escalation the work goes back to the run's tier. A switch T3 refuses, or Token
  efficiency mode being off, is said in the chat and the run carries on.
- **The owner can steer a run at any time.** Their plain comment joins the chat while it plans, works or fixes, and
  answers a run that asked something. In review, or before or at its merge, talking is free: a comment (the chat is told
  to answer it on the issue) or a message typed in the work chat moves nothing, ends no review and drops no approval. The
  run's ticks then look for a change while that chat's turn goes on and after it: uncommitted changes in its worktree that
  were not there at the hand-over, new commits there or on the PR, or a new `card.json` (also `question` or `escalate`).
  At the first one the run goes back to work: the review is ended (the companion's hand-over withdrawn, the agent's own
  review chat stopped), a merge still waiting is dropped, and the change is reviewed again before anything merges. While
  the turn runs (or waits for its background work or helpers) nothing merges, also not on the owner's Merge, and the card
  says so; with no change the merge then goes on by itself (`apps/backend/src/features/runs/utils/talk.ts`).
- **A PR merged on GitHub ends its run.** Every look of an open run that has a PR first reads it, at most about once a
  minute (and at once before the run would be held for a stopped chat or a review that ended without a verdict). Merged,
  by anyone, the run ends as `merged` whatever it was at, asking or held included: its ask is gone, a review still going
  is ended, and nothing more is sent to its chat. A GitHub that does not answer changes nothing, and a PR closed without
  a merge does not end it.
- **A chat that waits is never failed.** One reading, `waitingOn` in `packages/t3/src/db/waiting.ts`, says whether a
  quiet chat still waits, on what and since when: a question or approval open to a person, a queued or held message, a
  usage limit until its reset, a run a restart cut that T3 carries on, a helper still working or between its turns (at any
  depth, also on a linked machine), a background command it waits on (not a server left running), a pull request T3
  watches, or a scheduled task that comes back to it. A wait that can't come back stops counting: each kind has a longest
  time, and a helper on a machine unlinked or unreached for an hour is not counted. Every feature that would remind,
  fail, time out, settle or clean up a quiet chat asks it first (reviews, companion tasks, mentions, watches, Docket
  runs, chat settling, chat retention and worktrees); while it waits their time limits pause, and the card or status line
  says what it waits for. After a long wait the owner gets one note that nothing failed. A chat that ended with nothing
  pending gets the one reminder and then fails with the reason. A review marked failed whose verdict later reaches GitHub
  comes back by itself. A check that could not be made (T3 or a channel not there yet) is never told as a failure. A run
  that asked its owner goes on by itself once the chat hands its file over.
- **Other rules of a run.** An owner's stop of a run's chat in T3 is final: the run holds until they Nudge, Resume or
  Stop it, and stopping a run withdraws its companion review: one not taken yet is never reviewed, one queued is
  dropped, one running is stopped. A PR whose head the companion already reviewed keeps that verdict: neither the run
  nor the companion reviews an unchanged head again (the owner asking for a review still gets one). The run's own review
  chat covers the commit the PR had when the review began (recorded then, and when the chat is told to look again): a
  push during the review means the new commit is reviewed, and a GitHub that does not answer then holds nothing. A
  companion's review names its own commit. With a companion every round of review is handed to it first; the run's own
  chat, with the same brief, does only a round the companion refused or was late for. A verdict with no commit never lets
  a merge through. A run a watch follows
  keeps what it asks off its card until the watch passes it on; one the watch lets go says everything on its card from
  then on, until a Resume has the watch take it back.
- **A PR asked for again, and who may stop its reviews** (`apps/backend/src/features/reviews`). Nothing starts a review
  on a push: each review is asked for. A PR asked for while its review is queued meets that one (the chat reads the PR's
  head when it starts, so it reviews the newest). Asked for while a review runs and the PR has been pushed to since, the
  running one is replaced if it is still being read, or paused for the usage limit, the sign-in or a slot, and has posted
  nothing: the new one is queued, then the old one is
  stopped as the owner's Stop does, and its followers follow the new one (its end reads "newer commits were pushed" and
  tells nobody). One handed over, publishing or waiting on the owner is left to finish, and one more review queues
  behind it (its job waits for the running one to end). Further asks meet the queued one. A replacing review also builds
  on the stopped one's unpublished work: each QA child appends every claim to `qa-claims.jsonl` in the review's folder as
  it settles, and before the newer chat starts the companion copies those claims, the claims plan, the early code
  findings and the pictures into its folder (`utils/carry.ts`, following no links; a chain carries on). Its brief names
  the stopped head: passed claims the new commits can't reach are carried with their evidence, every other one is tested,
  none is dropped. A re-review builds on the last
  review posted: the brief splits the pull request's own change from what its base brought in (the review keeps the base
  it read), ends at once when the change is only rebased and nothing is open, and in a stack leaves what only lower
  layers changed to the top. The
  author of a pull request (its GitHub login paired with them in the hub's GitHub people) can write to the companion to
  stop, pause or resume its reviews of their own pull requests: one quick-tier call tells that request from anything
  else, code resolves which of their running or queued reviews it means (it asks back only when it cannot tell), a
  running one stops as the owner's Stop does (named for the author), a queued one leaves its queue, and a paused PR turns
  down a colleague's ask until its author resumes it (the author's own ask for it, or the owner's, lifts the pause).
  Someone else's pull request
  is declined. It works with vacation mode on: the vacation path hands it to the reviews instead of drafting a reply for
  the owner, and records it in the digest and the hub's vacation list.
- **Commands are explicit** (`features/channels/utils/command-word.ts`): a word with `/` or `$` right before it at the
  start of a message, mention or trigger word aside (`/status`, `/btw <question>`, `/watch <PR>`, and the owner's own
  `/assign @Name <project>`). Nothing is guessed:
  plain words and a command nobody handles are ordinary messages. An agent that reads such a want in plain words hands
  it over as an outbox item (`{"type": "command", "name", "rest"}`), and the companion runs it for whoever asked in that
  turn, with their rights, where they asked (`status`, `watch`, and `assign`, which a colleague's turn can't run and
  whose answer goes to the owner alone); `channels/utils/commands.ts` is the one list of commands.
- **`/status` is answered at once** (`features/companions/utils/status.ts`). In a task's thread it is a side answer
  about that task; elsewhere, where the companion would act on it, it is answered by code from its own state: no chat,
  no model call, no task, and nothing is handed to a running chat. A colleague gets their own pull requests' reviews,
  those they asked for and their own tasks, with bare counts of the queue (nobody else's titles or names), where they
  asked. The owner gets everything, only where they alone read it: asked anywhere else, in their own chat.
- **A review leaves the whole checks to CI** (`packages/platform/src/review/brief.ts`, every mode and every child). Test
  suites, type checks, linters and builds that only check are read from CI's result for the head commit; a review runs
  only a single test file or test that settles a candidate or a claim, or a check CI does not run. CI still running is
  noted, not run again.
- **Phone claims** (`image/docs/phone-qa.md`, which the brief points a QA lane to). What a PR changes in a phone app is
  tried on an Android phone: the one of the repository's QA kit here when it has `phone/`, else an emulator here when
  `android-emulator available`, else by a QA child on a linked machine of the same person (`delegate_task` with
  `target.environmentId`), which gets the whole job in its message. Each emulator run takes a
  phone of its own (`android-emulator take`/`give`), so several chats can test at once: as many as the machine can
  carry, measured at each take (`image/phone-room.ts`: free memory inside the container's limit, about 7 GB a phone with
  some kept back; the cores left once the host's steal and a quarter for everything else are off, about 4 for a phone
  drawing on the processor; CPU pressure and idle cores). A first phone always passes the processor rules, emulators
  started some other way count, and `--wait` serves callers in order of arrival. `android-emulator room` says whether two
  could start now. A review asks for one phone unless it does. In a GitHub stack the phone claims of a layer are not run
  on it but once, on the highest open layer above that changes the same app, unless risky by themselves or asked for.
  A phone nobody drives for 30 minutes is taken back, and native builds queue (`build-lock`). It has 45 minutes
  of its own once the app is on its phone; a native build before that takes the time it needs. T3 carries no file back from a linked machine, so its pictures come as small WebP files in base64 in its
  report; the lead reads them from its own T3 database (never retyping them) and checks each sha256. What worked (`here`
  or the linked machine) is noted in the repository's QA kit README.
- **QA kits** (`apps/backend/src/features/qa-kits`; contract `packages/platform/src/review/kit.ts`). A repository's kit
  is the folder `~/.agentlab/qa/<owner>-<repo>/` whose scripts bring its app up for a review's QA, described by its
  `kit.json`. The owner can have the agent make or remake it from the old reviews (the hub's Sign-ins page, "QA kits"): one
  chat at a time on the standard tier, which builds in `<kit>.next` and switches only once the new kit is proven. A kit
  also holds tested flows (`flows.mjs`, proven by `flows.check.mjs`) for the pages and controls reviews keep visiting; a
  review checks only the flows its plan's QA groups use and uses them before writing a locator. Kits made before have
  none and work as before. A phone app's kit made while `adb` reaches a phone or emulator also has `phone/`: `up.sh`
  puts a pull request's app on that phone (a release build made once, with that head's JavaScript bundled into a copy),
  `down.sh` gives it back clean, and a review uses them instead of building. A kit's copies, and a review's, are built and served as files (a phone app's web copy too);
  where only a dev server works it runs without file watching and is stopped once its claims are done.
  `up.sh` run again with a name it made brings that copy back (after its servers died or the agent's container was
  recreated) instead of building one anew. In
  `qa-browser check` and `page` (`image/qa-check.ts`) a wait for an element is 10 s at most, and a check whose locator
  matched nothing is reported as `NO MATCH` after one try; the unchanged file run again tries it twice. Such a wait ends
  sooner when nothing matches, hidden elements included, and the page has been at rest for a second (no request in
  flight, nothing received, no DOM change or running animation, no timer due within the wait); a second try and the
  unchanged file run again wait in full. A page whose address answers 5xx while it is opened fails there and then.
  For one page at several window sizes or colour schemes both give `sizes` (`image/qa-sizes.ts`): a load at the widest,
  then the page resized to the narrowest against one loaded there; where they match the other sizes are resized, else
  every size is loaded anew.
  They also say, without changing a result, when a script loaded an address again only for another size or scheme.
- **One service for a review** (`apps/backend/src/features/reviews`). Every source asks the same way:
  `reviews.request({pr, by, via, rereview?, approvedBy?})` with `via` one of chat, hub, docket or agent (a thread reply is
  not a request: it routes text into a running chat). Its one gate (`utils/gate.ts`) says go, queue (follow the review
  going, or queue behind a running older head), hold (with a reason, and when to look again) or refuse (with a reason and
  the words to tell the asker); the answer is recorded and told through the one renderer (`utils/view.ts`: the batch card,
  a colleague's status line, the hub's rows and the case screen all read one review view, through conversations' head).
  A request's id is its review job's id. Its lifecycle is the XState machine in `review.machine.ts`: requested, waiting
  (why: slot, author_paused, sign_in, limit, agent_restart, earlier_review, owner_answer, linked_machine, stack_layers,
  other; since when), reviewing,
  handed, publishing, then approved or changes (posted, done), or asked, failed, stopped; only `utils/lifecycle.ts`
  moves a state, and a restart picks a review up with `resume` (a handed review goes on to publishing and is posted again
  from its review file). Entries stored before the lifecycle map onto it when read (queued is requested, paused is
  waiting for the sign-in or the usage limit, waiting is waiting for the owner's answer); the migration only adds columns
  and indexes. A review held before it starts says why on the card, its status line and the trace ("waiting: usage limit
  until 2:30 PM", "waiting: sign-in"); when the limit or the sign-in ends (a re-login included: a limit that began before
  the agent's last sign-in holds nothing), the pass releases every review it held and promotes their delayed jobs at
  once, not at each one's own look. Every transition, gate decision, ladder choice, wait, restart, publish result and review-guard refusal
  is one `trace` event on the review's key (its request's id until its task exists), and `conversations.trace` builds the
  review's timeline from them (an older review shows the events it has, and a step that should be there and is not
  recorded reads "not recorded"). The hub's case screen of a review shows it, a Reviews row opens it, search finds a
  review by `owner/repo#N` or a PR address, and a re-review links to the earlier one and back. `scripts/arch-check.ts`
  (`review-service`) fails any file outside the service that queues a review job, moves a review's state or writes the
  reviews table.
- **Review slots and the queue** (`utils/linked.ts`, `utils/slots.ts`, `utils/queue.ts`). "Reviews at a time" counts
  reviews at work on this machine. One whose code review is posted and whose chats here have been quiet for a minute,
  while a chat of it on a linked machine goes on, gives up its slot (wait `linked_machine`); it goes on without waiting
  for one when its lead runs again, and no more are let off than there are slots, past which the slot is kept. A paused
  review keeps its slot. Queued reviews run in the order they were asked: a review held before it started keeps its
  place (its order is its BullMQ priority), and "ahead" counts that order. The one exception is the top of a GitHub
  stack (`utils/stack-order.ts`), which runs the claims the layers under it hand up: when its turn comes while one of
  them is queued or running (or a stack review is going through them), it waits "after the other layers of its stack"
  (wait `stack_layers`), holding no slot and counted ahead of nobody, and is woken as the last of them ends, in the place
  it was asked in. A layer that failed or was cancelled is not waited for. The stack is read once per queued review, only
  when another review of its repository is queued or running; when it can't be read the order stays as asked. A companion
  tells the agent where a
  hand-over's review is (`POST /api/handovers/progress`: queued and how many ahead, running since, or waiting for what);
  the agent's Docket run shows it on its card, and `companionWaitMs` counts only the time without such a sign (one older
  than 10 minutes is none), so no second review starts beside one that is queued, running or waiting. Either side may be
  older than the other: without the call, or the snapshot's `linked` field, it works as before.
- **Storage** shows each disk's real filesystem and size, live btrfs conversion progress, and disk images no agent
  uses (look inside, archive or delete, admins only; the same as `agentctl disk`).
- The gate allows any verified user with an agent onto `hub_domain` (admins always); `coolify_domain` stays admins only.

## Config: `cluster.toml`

Lives at `/etc/agentlab/cluster.toml` (root, 0640). Full annotated example: [`cluster.example.toml`](../cluster.example.toml).
`agentctl` validates it and writes the resolved form to `<data>/rendered/cluster.json`, which is the ONLY config the
gate, hub, edge and host services read (mounted read-only). Shape of `cluster.json`:

```json
{
  "name": "example",
  "domain": "agents.example.com",
  "hub_domain": "agents-hub.example.com",
  "coolify_domain": "",
  "hooks_domain": "",
  "publish_via_gate": false,
  "access_log": false,
  "pair_domain": "{id}-t3.example.com",
  "short_host": "",
  "short_host_set": false,
  "timezone": "UTC",
  "data": "/srv/agentlab",
  "deploy": "coolify",
  "isolation": "sysbox",
  "publish_address": "127.0.0.1",
  "auth": {
    "mode": "cloudflare-access",
    "ingress": "cloudflared",
    "admins": ["admin@example.com"],
    "admin_open_agents": false,
    "allow_domains": [],
    "cloudflare": { "team": "example", "audience": "<AUD tag>" },
    "tinyauth": { "domain": "" },
    "hub_port": 8443
  },
  "hub": { "publish": 0, "extra_stacks": [], "extra_secrets": { "folder": "", "map": "", "label": "Other secrets" } },
  "agents": [
    {
      "id": "sara",
      "owner": "sara@example.com",
      "memory": "12g",
      "cpus": 4,
      "upstream": "http://agent-sara",
      "hostname": "agent-sara",
      "image": "",
      "publish": {},
      "path": "/srv/agentlab/agents/sara",
      "storage_unit": "",
      "subnet": "10.207.1.0/24",
      "pair_host": "sara-t3.example.com",
      "color": ""
    }
  ],
  "storage": { "mode": "shared", "pool_size": "", "pool_image": "/srv/agentlab/disks/pool.img", "person_size": "80g" },
  "limits": {
    "total_memory": "96g",
    "service_memory": "2g",
    "agent_pids": 16384,
    "job_memory": "auto",
    "agents_cpu_weight": 20,
    "host_cpu_reserve": "auto",
    "throttle": { "agent_gb": 12.0, "pool_gb": 96.0, "io_psi_max": 25, "cpu_psi_max": 80 }
  },
  "android": { "enabled": true, "system_image": "system-images;android-35;google_apis;x86_64" },
  "gpu": { "enabled": false },
  "builds": { "share": "person", "max_size": "", "max_file": "1g" },
  "backups": { "enabled": true, "keep_days": 14, "time": "03:30", "recipient": "" },
  "companions": [{ "name": "helper", "display_name": "Helper", "agent": "sara", "app": "slack" }],
  "t3": { "connect": false },
  "companion_policy": { "self_service": true, "max_per_agent": 0 }
}
```

Agent links are always `https://<domain>/...`; to open a specific agent, `https://<domain>/_agentlab/view/<id>?next=<path>`.

## Code layout

One workspace (`packages/*`, `apps/*`); a package is code with its own isolated logic that more than one app uses,
and nothing else is a package.

```
packages/
  ui/        the design system: the liquid-glass-ui kit's parts, tokens, components and patterns (web only)
  core/      Zod schemas and the types inferred from them: every shape that crosses an app boundary
  t3/        the T3 client: start, message, nudge, stop, turn, auth, typed errors (only accounts imports it)
  platform/  backend infrastructure several apps share: evlog, BullMQ queues, Drizzle and bun:sqlite helpers, the
             changes feed, auth and scope, cluster config, file helpers
apps/
  web/       the hub's frontend: src/app, src/features/<f>/{screens,hooks,api,state,utils,components}, src/shared
  backend/   every service: src/features/<f>/ (each feature once), src/core for what several features share (the
             infrastructure as classes with a static layer in core/<concern>.ts, pure helpers in core/utils/<concern>.ts),
             and src/entry/<target>.ts per deploy target (hub, docket, accounts, companion, channels, gate, host, and
             agent-tools/<command>.ts); docker/ (the services' Dockerfiles), drizzle/<target>/ (their migrations),
             docs/. An entry is one file per target (its layers, routes and start; `entry/` holds no folder of
             glue besides the agent commands): a target's servers, wiring, settings and migrations are the features'
             (a first-start migration is in the feature that owns the data it carries over, e.g. a `migrations/`
             folder), and what several features share is a service in src/core. scripts/arch-check.ts fails on any violation
  agentctl  local   the two CLIs: src/features/<f>/ (a command is the feature's command.ts, which only main.ts and other
                    commands import; every service is `make(util, ...)` over the core's Util, so a test hands it a fake
                    one), src/core (the Util, Lock, Config, Steps, Verified and Treehash services; no plain function
                    wraps one) and src/core/utils, main.ts (runs the command as an Effect over the services; its seam
                    takes a fake Util, Lock and services)
tests/
  <app or package>/<feature>/{unit,integration,e2e,fixtures}, backend/support/<target>, support (the harness), arch (the scripts')
```

- **Layers.** A feature's files are its roles: `controller` (auth, then the service, then error mapping), `service`
  (the rules), `repository` (the database and nothing else), `schema`, `machine` (XState, for real state machines),
  `jobs` (BullMQ), and `utils/` for helpers longer than one expression. Ingress runs edge, gate, controller, service.
  Backend code is Effect: services are `Context.Service` classes with a static layer, errors are
  `Schema.TaggedError`, one `Effect.provide` at `main`, and one evlog wide event per operation.
- **Imports.** `web` imports only `ui` and `core`; no app imports another app; only the `accounts` entry reaches `t3`, and a deploy target never imports another target's code; a package
  never imports an app; a feature reaches another feature only through its `index.ts` and never its `utils/`; shared
  `src/core` sits below the features and imports neither a feature nor an entry, and a feature never imports an entry
  (an entry composes features: what a feature needs of its deploy target, such as the host, the agent's context or the
  runner, is a `Context.Service` in core or in a feature, which the entry's layer provides; a lower feature reaches a
  higher one through a small port service it yields and the higher one fills). Only an entry (and a CLI's `main.ts`)
  runs an Effect: a feature serves its handlers as Effects and the entry's `Runner` runs them. Code never imports a path that climbs
  (`../`): inside an app, `@/` is that app's `src/` (`@/features/watches/index.ts`, `@/core/database.ts`; each app's
  `tsconfig.json` and the web app's Vite config map it) and `./x` names a file of the same folder or below. Tests
  import through the root's `package.json` `imports`: `#<app>/src/...`, `#tests/...`, `#packages/...`, `#scripts/...`
  (`#web/*` and `@/` in the web tests); a test reaches only its own app's tests and `tests/support`; none sits beside
  the code it tests. `arch-check` counts a `../` import as a `relative-import` violation.
- **One owner per fact.** No state is stored twice and no rule or helper written twice: a second copy is deleted in
  favour of its owner. Schemas use real columns, foreign keys, an index for every hot query and times in ms.
- **Time is integer epoch ms everywhere.** `now()` (`core/utils/clock.ts`) is `Date.now()`; an instant or a duration in code,
  a column (`*_ms`), a JSON document and an API field is ms, a constant says so (`*_MS`, from `SECOND_MS`, `MINUTE_MS`,
  `HOUR_MS`, `DAY_MS`), and the web formats ms. A unit another system fixes stays and is converted once at the edge: JWT
  claims, a chat app's message timestamps, GitHub's and T3's own times, a config file's documented unit (read as given), and
  the wires to agents the owner updates on their own (named in `packages/core/src/wire-time.ts`). A step that moves old
  seconds to ms is one-time, recorded, and keeps a copy first.
- **Enforcement.** Two things only: `scripts/lint/agentlab-plugin.ts` (an oxlint plugin: `zones`, `file-roles`,
  `no-loose-helpers`, `no-raw-style`; the rules one file shows) and `scripts/boundaries.ts` (what needs several files:
  what a package lists, cycles, which code lives in one place only, where tests live). Every rule is on for all of
  `apps/` and `packages/`, with no exception list: `scripts/lint/known-breaks.json` stays empty and `boundaries` fails on an entry.
  `scripts/arch-check.ts` measures the move to the target layout (apps `web`, `backend`, `agentctl` and `local`; every
  backend feature once, on Effect services, with one entry per deploy target): it prints every violation by app and
  feature and fails on any violation (there is no count file and no allowance). Besides the layout, the
  imports and `console` (and `process.stdout/stderr` writes outside the platform's stdio helper and logger), it
  counts the layering rules `entry-folder` (an entry is one file: no `entry/<target>/` folder), `layer-up` (no feature
  imports an entry; core imports no feature and no entry) and `run-effect` (no `Effect.run*` in a feature or in core),
  and four rules for "Effect everywhere" (`scripts/arch-effect.ts`): `effect-io` (I/O
  outside an Effect: sqlite, fs writes, fetch, spawn, BullMQ, sockets, timers; pure functions are fine),
  `effect-feature` (a service in every feature, each role file one `Context.Service` class with a static layer, a
  repository on the shared `Database`, controllers and commands running Effects, no async function, await or promise
  chain in a service or repository outside the Effect that awaits it, `core/<concern>.ts` the same),
  `effect-errors` (a feature's services and repositories fail with tagged errors, never throw) and `role-shape` (role
  files named by role, one class per file named `<Feature><Side?><Role>` with the tag `agentlab/<feature>/<Class>`, no
  exported free functions, `index.ts` exporting `<Feature>Layer`, `schema.ts` and `errors.ts` holding only their
  feature's tables and errors, pure `utils/`).

## Server layout

`data` defaults to `/srv/agentlab`.

```
/etc/agentlab/cluster.toml          the config (edit, then `agentctl apply`)
<data>/secrets/                     root 0700: cloudflare token, coolify token, per-agent secrets.env, companion secrets
<data>/disks/pool.img               shared mode with pool_size: one sparse ext4 image, mounted at <data>/agents
<data>/disks/<person>.img           per-person mode: one image per owner (slug of the email), mounted at <data>/people/<person>
<agent dir>                         home/ workspace/ linuxbrew/ — <data>/agents/<id> (shared) or <data>/people/<person>/<id>
                                    (per-person); cluster.json agents[].path is the resolved host path, use it everywhere
<data>/shared/android-sdk/          one Android SDK + system image, mounted read-only into every agent
<data>/volumes/<name>/              a [volumes.<name>] without its own source, mounted into the agents it names
<data>/companions/<name>/           a companion's data (companion.db, heartbeat, settings); removed ones in .removed/
<data>/files/<id>/                  the agent's file manager config and database
<data>/state/                       agentctl's own state (companions.json, subnet numbers, seeded companions)
<data>/state/instructions.md        the instructions for everyone (see "Instructions for everyone")
<data>/hub/                         hub state and the host API's socket (host.sock)
<data>/docket/                      Docket's database (docket.db) and files/: uploads (images and PDFs) and, in
                                    files/linear/, the size-capped cache of Linear's uploads fetched with a board's key
<data>/builds/                      shared builds' files (Docket's uid, 0700), mounted into Docket alone
<data>/queues/<stack>/              each stack's queue (Valkey's socket and append-only files): host
                                    (agentlab-queue.service), hub, docket, companion-<name>
/opt/agentlab/                      Bun (bun/), Valkey for the host (valkey/), and releases/<commit>: what every host
                                    program, the host agent and the gate, hub, Docket and channels containers (which
                                    mount the folder read-only) run (releases/current)
<data>/backups/<YYYY-MM-DD>/        nightly backups (T3 and companion databases, config, secrets, state, bark); with
                                    [backups] recipient one <YYYY-MM-DD>.tar.age file per night instead
<data>/audit/<gate|hub>/            root 0700 (gate's: its uid's): admin-access.jsonl, the admin audit log (see "Logs")
<data>/logs/edge/access.log         root 0700: Traefik's access log, only with [cluster] access_log = true (see "Logs")
<data>/rendered/                    generated: cluster.json, compose/<stack>/docker-compose.yml, edge/dynamic.yml,
                                    firewall/agentlab.nft, t3/policy.json (T3's policy, mounted into every agent)
```

## Storage

agentlab has **one disk budget**, `[storage] budget` (default `100G`), and **the agents' pool is that budget**: with a
pool image (`pool_size` set, which only turns it on) the image is the budget's size, never smaller, and `apply` never
shrinks a live pool below it. Everything agentlab writes that can live in the pool does, so one physical cap holds it
all. Each part in the pool has a share of it, and the shares add up to 100% (`@agentlab/core/storage`, `SHARES`):

| Part                      | Share | What                                                                                                 |
| ------------------------- | ----- | ---------------------------------------------------------------------------------------------------- |
| Agents                    | 70%   | the agents' folders, their worktrees and caches                                                      |
| Host agent                | 12%   | its folder                                                                                           |
| Build cache               | 8%    | agentlab's BuildKit (builder `agentlab`, its state volume bound into the pool), its GC at this share |
| Backups                   | 3%    | `<data>/backups`, rotated to stay under the share                                                    |
| agentlab's Docker volumes | 2%    | its check caches, bound into the pool (`agentlab.pool=1`), removed once unused                       |
| Releases                  | 2%    | `/opt/agentlab/releases` (current and one other) and `/opt/agentlab/bun`                             |
| Queues                    | 1%    | `<data>/queues` (Valkey's data)                                                                      |
| Shared builds             | 2%    | `<data>/builds`, the least recently used dropped to stay under it                                    |

Folders kept at a fixed path are subvolumes in `<data>/agents/.agentlab/<name>`, bind-mounted at their path. `apply`
moves one in once (a transient `agentlab-pool-<name>` unit: copy live, stop its writers, copy again, check, keep the old
folder as `<path>.before-pool`, bind, start again; the queues' move stops `agentlab-queue.service` and the containers
holding the folder for the final copy). It also writes the mount list `<data>/rendered/mounts`, which
`agentlab-disks.service` (a shell script, since Bun and the releases live in the pool) mounts before Docker starts.

**Outside the pool** are only what lives in Docker's store, which the host shares with its other stacks (a media
stack, Coolify) and agentlab never moves: agentlab's **images**, held small by GC (each stack's current tag and
`agentlab/agent:previous`; the rest go after every deploy), and the **logs** (containers' json logs, 10 MB × 3 each,
and journald, capped at 500M). Both are shown apart, "outside the pool", and are not in the pool's %.

The pool is measured by what its filesystem holds, folders by `du`, Docker by its own accounting. The watcher measures
it every 10 minutes into `usage.json` (`budget`); `agentctl doctor` and the hub's Storage page show the pool against the
budget and flag any part past its share. On WSL the distro's disk is capped at the budget plus `[wsl] disk_headroom`
(see Windows + WSL hosts), and its free space is measured too ("WSL disk"), since the pool, Docker's store and Ubuntu
together could fill it before the pool fills.

**Levels** (one rule, `WARN_AT`/`BLOCK_AT`, `levelOf`). At 80% of the pool, of the WSL disk (or under 8 GB free on it),
or of an agent's share (the disk it lives on; on a shared pool what the agents hold plus what is left in the pool, so
passing their planned 70% alone alerts nobody), the admins get a push and every affected agent gets a short notice in
its T3 (through `@agentlab/t3`), at the crossing and again each time it is 3 points fuller. On a shared pool the host
agent is told too, and a crossing or recovery starts a trim, so freed space reaches the disk under the
pool. The notice goes into the chat an earlier storage notice started while that is still open, else the owner's newest open chat (never a settled, archived, deleted, subagent, worker or
check chat), else a chat of its own in the agent's workspace titled by what it is ("Disk 80% full: free space"), which
the owner can settle. The host keeps that chat per agent and alert kind in `alerts.json` (`chats`). The notice gives
the agent the owner's permission to start deleting right away, without asking (its own scratch, build caches, finished worktrees,
test temp folders, Docker build cache and unused images it made) and says what never to delete (unsaved work, other
people's data, live databases, secrets, the agents pool). The janitor starts at that same crossing (80%) and cleans on
its own. At 95% (on the WSL disk, or under 4 GB free), new image
builds, deploys and heavy jobs are refused with the reason until space is freed; `agentctl update` and `images build`
clean first and refuse only if that was not enough, and a WSL disk reaching it starts the janitor's Docker cleanup.

**Cleaning is part of every step, never later.** After every build and deploy (and in `agentctl storage clean
[--dry-run]`, and the janitor): BuildKit's cache is pruned to its share; agentlab's images no container uses go, keeping
each image's current tag and `agentlab/agent:previous`; agentlab's volumes no container uses go. Check scripts label
every image, container and volume they make `agentlab.check=1` and remove their per-run ones at exit. Release folders
keep current plus one. The janitor removes T3 worktrees that are idle and safe (no uncommitted or unpushed work) and
idle package caches. Backups are rotated to their cap. `agentlab-fstrim.timer` trims the pool and `/` every
4 hours, since the sparse pool image and the WSL disk only shrink after a trim. A WSL disk that reads as filling up is
trimmed first; people and agents are told only if it still is at the next measurement, or at once when builds are already refused.
While agents write all the time the kernel's own discards (`discard=async`) fall behind, so the storage check also trims once the
agents' disks hold back 4 GB of freed space, at most every 10 minutes, and that space counts as free on the WSL disk unless
builds are already refused.

**New worktrees have their packages.** On an agent's btrfs disk, `git worktree add` (the image's git shim,
`agent-git-worktree`) clones the worktree copy-on-write from the main checkout, with that checkout's index, so git does
not read every file again. Its `node_modules` comes from a copy
kept for what the target commit installs: its lockfiles, `patches/` and package manager config. The repository keeps
the three latest used in `<git dir>/agentlab-packages`; one is made after a full install finishes in any checkout (the
throttle's `agent-throttle-run`), in the background and behind everything else. A worktree gets it as a snapshot (with
the workspaces' own `node_modules`), so an install there finds nothing to do and nothing done in one reaches another. A
commit without a copy starts from the latest one, and without any from the main checkout's packages. Two chats that
change the same lockfile each install the difference once; the first to finish is what later worktrees get.

A worktree made any other way (the real git by its path, T3 filling one itself) gets them from a `post-checkout` hook in
the image's system git config (`image/gitconfig`), which runs before the repository's own hooks and never fails a
checkout. A full install in a linked worktree without `node_modules` (T3's storage cleanup removes it), or with only
dot entries in it (an install that stopped) where the kept copy holds packages, gets them first, before it waits for the
throttle, unless another install is running there; `npm ci` and `pnpm ci`, which delete them, do not. On a disk without
reflinks a worktree is a plain one.

**New work starts from a fresh default branch.** A new worktree on a new branch whose base is the default branch's name,
the main checkout's HEAD or nothing starts at a freshly fetched `origin/<default>` (`features/toolbox/base.service.ts`,
behind the git shim's `worktree add` and `branch --no-track --`, the step T3 makes a worktree's branch with). A base
somebody chose stays: another branch, a tag, a linked worktree's commit, a commit or branch an agent's own shell names,
work that is on no remote. One fetch with a 5 s limit serves everyone who asks within 30 s; without a network the refs
that are there serve. The local default branch is fast-forwarded with it while it has no commits of its own and nothing
tracked is changed where it is checked out, and `agent-worker`'s `keep-main` job does the same every 10 minutes for
every main checkout under `/workspace`. A fast-forward and a code index build of one repository never run at once
(`<git dir>/agentlab-tree.lock`), and a checkout that only followed origin is indexed again at most once an hour (its
own changes: every 10 minutes); a repository given up after aborted builds is tried again nightly.

**Main copies are read only to chats.** A repository's main checkout under `/workspace` is what worktrees come from, so
`agent-main-guard` keeps an agent's own tools out of it: a `PreToolUse` hook of Claude Code (Edit, Write,
NotebookEdit) and Codex (`apply_patch`) refuses a file of it that is tracked, or new and not ignored, and the git shim
refuses an agent shell's commit, merge, rebase, cherry-pick, revert, am, reset to another commit and switch to another
branch there. A refusal says what to run instead, and how to take uncommitted changes into a worktree. Fetch, a
fast-forward to `origin/<default>`, switching back, stash and finishing or aborting an operation stay allowed, as do
ignored files, linked worktrees, repositories without a remote and everything T3, agentlab's jobs and a person do. A file written by a shell command is
not seen by the hook; the commit refusal is what catches it. `keep-main` also returns a main checkout left on another
branch to the default one when nothing there can be lost (nothing uncommitted or untracked, every commit on a remote, no
operation under way, no process working in it, HEAD not moved for a day); the branch stays. All of this is the Sign-ins
page's "Protect main" switch (`protect_main`), on unless turned off.

**Worktrees live in one folder, and are found through git.** The folder is T3's `worktreesDirectory`, which
`agent-config worktrees` sets to `/workspace/worktrees` at start unless the person chose one. An agent shell's
`git worktree add` for a workspace repository elsewhere is refused with the right path (agentlab's own data under
`~/.agentlab` is exempt). The janitor doesn't depend on that: it asks every repository in the agent's workspace and home
for its worktrees (`.git/worktrees/*/gitdir`, read on the host as data through open folders, only paths inside the
agent's own files), and walks the worktrees folders for those their repository forgot. A worktree a chat makes by hand is
marked as its own (`agentlab-chat` in its git folder), so a finished review takes it along.

**Pull requests that build on each other become one stack.** After a `gh pr create` (the image's gh shim) or T3's
`pull_request_create` (a PostToolUse hook of Claude Code and Codex), `agent-pr-stack` compares the new pull request with
its author's other open ones from branches of the same repository, by the commits they share past the trunk. For the
nearest one it builds on (or the one built on it) it sets the upper one's base and creates or grows a GitHub stack, over
REST through `gh api`. It never pushes or rebases, puts a changed base back when GitHub refuses the stack, gives up after
20 seconds, and tells the model or the person only when there is something to say. The agents also get GitHub's
`gh stack` extension and skill.

## Containers and networks

| Container            | Image                                                                                                                        | Networks                                                                                                                                              | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-<id>` (alias) | `agentlab/agent`                                                                                                             | `agentlab-<id>`                                                                                                                                       | runtime `sysbox-runc` or unconfined opts; `cgroup_parent: agentlab.slice`; mem/cpu limits; `/dev/kvm` when Android is on; `/dev/dxg` and WSL's drivers (read-only) when `[gpu]` is on; for an agent with `gpu = true` the NVIDIA driver for its own programs: on Linux its device nodes and its CUDA/NVML/NVENC/NVDEC libraries read-only at their sonames in `/usr/local/nvidia/lib` (CDI's hooks can't run under Sysbox), on WSL `/dev/dxg` and WSL's drivers, with `nvidia-smi` and env `LD_LIBRARY_PATH` and `AGENTLAB_GPU` (the driver's version, or `wsl`); env `AGENT_ID`, `AGENT_OWNER`, `AGENTLAB_DOMAIN`, `AGENTLAB_HUB_URL`, `AGENTLAB_PAIR_HOST` (empty when none), `AGENTLAB_AUTH_MODE`, `AGENTLAB_ISOLATION`, `AGENTLAB_PUBLISHED` (`t3=7101,...`) and `AGENTLAB_PUBLISHED_HUB`, `ANDROID_ENABLED`, `ANDROID_SYSTEM_IMAGE`; `rendered/instructions` read-only at `/etc/agentlab-shared`; `/dev/net/tun` in both modes; fixed IP `.2` in its subnet; the image has its own HEALTHCHECK; `[agents.publish]` (one-person setups) maps host ports |
| `files-<id>`         | `gtstef/filebrowser` (pinned in `versions.json`)                                                                             | `agentlab-<id>`                                                                                                                                       | in the agent's stack; uid 1000; mounts only that agent's `workspace` (and `home` read-only); config in `<data>/files/<id>` (not on the agent's disk); noauth behind the gate; fixed address `.3` on the agent's network, held by the firewall like the agent (answers the edge, opens no connection); `home` browsable but not indexed, so search and folder sizes cover only `workspace`; heavy folders excluded from indexing; no storage bars (File Browser can only show indexed or pool-wide sizes, so the hub's Storage page is the one place for stored sizes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `edge`               | `traefik` (pinned in `versions.json`)                                                                                        | `agentlab-edge` (fixed `10.207.0.2`) + every `agentlab-<id>` (+ `agentlab-edge-hub`, fixed `10.207.253.2`, with the Cloudflare private-network route) | entrypoints `ingress` :8088 (:80 for private names; published `127.0.0.1:8088`; public ingress adds :80/:443; private HTTPS adds :443, container only), `routed` 127.0.0.1:8089, `ping` 127.0.0.1:8082 (its health check, `traefik healthcheck`); file provider `<data>/rendered/edge/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `cloudflared`        | `cloudflare/cloudflared` (pinned in `versions.json`)                                                                         | `agentlab-edge` (+ `agentlab-edge-hub` with the private-network route)                                                                                | private names only: the tunnel, next to the edge; no host ports; `tunnel --protocol` from `[cloudflare] protocol` (empty: `auto` for private names, else `http2`. Gateway looks a private name up through the tunnel, over UDP with QUIC; HTTP/2 carries no UDP, so those lookups go over TCP and often time out. QUIC needs outbound UDP 7844: blocked from the start, `auto` falls back to HTTP/2 after about 2 minutes; lost later, cloudflared retries QUIC without falling back)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `gate`               | `agentlab/gate`                                                                                                              | `agentlab-edge` + every `agentlab-<id>`                                                                                                               | `:8080`, reads `cluster.json`; asks agents for onboarding state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `tinyauth`           | `ghcr.io/tinyauthapp/tinyauth` (pinned in `versions.json`; `[auth.tinyauth] image` overrides, ≥ 5.1.3: fixes CVE-2026-77560) | `agentlab-edge`                                                                                                                                       | tinyauth mode only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `docket`             | `agentlab/docket`                                                                                                            | `agentlab-docket` (with the hub) + every `agentlab-<id>`                                                                                              | `:8080`; with `[hub] publish`, also `:8082` on its fixed `10.207.255.3` on `agentlab-docket` only, the one listener (used by the hub's published listener) that takes a request without a sign-in as `DOCKET_PUBLISHED_OWNER`; uid 10002; its stack `agentlab-docket` with its own queue (service `queue`, no network); data `<data>/docket` and `<data>/builds`, secrets `<data>/secrets/docket` (each agent's link key, the gate key's copy, boards' Linear keys)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `hub`                | `agentlab/hub`                                                                                                               | `agentlab-edge` + `agentlab-docket` + every `agentlab-<id>`                                                                                           | `:8080` (web and API), `:8081` (Docket's notices, its network only); mounts `rendered/` ro, the host API socket (`hub/host.sock`), `companions/`, `secrets/`, each agent's `path` at `/agents/<id>`, its state `<data>/hub/data` at `/data` (`hub.db`: push subscriptions and settings, what was sent, snoozes, display settings; the web push key); optional `[hub] bark_url` / `bark_public` turn phone pushes on; `[hub] publish` (one-person setups) maps a host port to `:8082` on network `agentlab-hub-published` (`10.207.254.0/24`, the hub's alone and its default gateway), the only listener that takes a request without a sign-in as `HUB_PUBLISHED_OWNER`; `[hub] extra_secrets` mounts another host folder of secrets (admins only, its own group, its own map)                                                                                                                                                                                                                                                                             |
| `companion-<name>`   | `agentlab/companion` (base)                                                                                                  | `agentlab-<agent id>`                                                                                                                                 | runs the agent's checkout `/workspace/companions/<name>` mounted ro at `/app`; talks to its agent's Accounts bridge; its API on `:8792` takes the hub's key only; its stack's own queue (service `queue`, no network)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Ports inside an agent: 3773 T3, 8790 Accounts, 6080 noVNC, 7681 terminal; the files sidecar listens on 80.

Stacks (one Compose project / Coolify service each, so deploying one never restarts another): `agentlab-core`
(edge, gate, hub with its queue, tinyauth when used), `agentlab-docket`, `agentlab-bark` (with `[hub] bark_port`: the Bark push server, data in
`<data>/bark`, in Coolify's core environment), `agentlab-agent-<id>`, `agentlab-companion-<name>`.

## Host services (systemd)

| Unit                        | What                                                                                                                                                                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentlab.slice`            | memory cap for all agents together, the host agent included (`limits.total_memory`; `"auto"` is RAM minus `limits.host_reserve`, whose default `"auto"` keeps 15% and at least 8 GiB)                                                  |
| `agentlab-disks.service`    | mounts the storage images (pool or per person) before Docker starts                                                                                                                                                                    |
| `agentlab-queue.service`    | the host's queue: Valkey on `/run/agentlab/queue.sock` (root only), data in `<data>/queues/host`                                                                                                                                       |
| `agentlab-throttle.service` | admission control for heavy jobs across all agents                                                                                                                                                                                     |
| `agentlab-watch.service`    | always-on watcher: usage, containers, events, the host API for the hub (`<data>/hub/host.sock`), agents' companion requests (within ~1 s), and the host queue's workers and schedules (below)                                          |
| `agentlab-firewall.service` | loads `<data>/rendered/firewall/agentlab.nft` (agents and their File Browser sidecars can't open connections to shared services or the host; an agent can't reach T3 Connect's tunnel port 7844 unless its T3 Connect value is `true`) |
| `cloudflared.service`       | the tunnel (token in `<data>/secrets/cloudflare-tunnel.token`)                                                                                                                                                                         |

`agentlab-throttle.service` is sandboxed (systemd-analyze security 9.4 → 4.9): `ProtectSystem=strict` with write access only to
the agents' folders (`<data>/agents`, `<data>/people`, each may be absent), `<data>/hub/watch` (the host program's
conversion marks at its start) and `<data>/hub/throttle` (the learned peaks); `ProtectHome=yes` (`read-only` when the data
folder is under `/home` or `/root`), `PrivateTmp`, `PrivateDevices`, `ProtectKernelTunables|Modules|Logs`,
`ProtectControlGroups` (it only reads cgroups and `/proc/pressure`), `ProtectClock`, `ProtectHostname`, `NoNewPrivileges`,
`RestrictSUIDSGID|Realtime|Namespaces`, `RestrictAddressFamilies=AF_UNIX` (Docker's socket, for `docker ps` and
`docker inspect`), `LockPersonality` and `SystemCallArchitectures=native`. Left out: a capability bound (it writes into
agents' folders as root and chowns to the agent), `MemoryDenyWriteExecute` (Bun's JIT), `ProcSubset=pid` (hides
`/proc/pressure`) and a system call filter. `70-units.sh` makes the two hub folders, restarts what changed, and fails
(so apply warns, and doctor shows the unit's sub-state) when a unit is not up or has restarted itself six seconds later.
The watcher's unit is not sandboxed yet: it runs agentctl, which mounts, runs Docker and writes across the host.

The host programs run on Bun from the current release (`/opt/agentlab/releases/current`, `bun apps/backend/src/entry/host.ts
<command>`). The watcher's schedules are jobs in the host queue, shown and run again from the hub's Manage page:

| Schedule          | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `janitor`         | twice a day, and at once when an agent's disk or the WSL disk reaches its warning level (80 %): finished worktrees, package caches, session scratch, agents' Docker leftovers, orphaned processes in agents, and what agentlab itself left on the host (below)                                                                                                                                                                                                                                                                                                                    |
| `backup`          | nightly backups (`backups.time`), keeps `backups.keep_days`; only with `backups.enabled`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `update`          | nightly `agentctl update --scheduled` at `updates.time`; only with `updates.agentlab = "daily"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `janitor-preview` | only from the hub's Cleanup page: the same cleanup, dry (changes nothing) and in seconds: it walks no folder to size it (sizes come from the storage page's last scan) and leaves sharing identical package files, which reads every one, to the real run                                                                                                                                                                                                                                                                                                                         |
| `deps-upgrade`    | daily: the workspace's packages, Bun and the third-party pins in `versions.json` (every stack's images, the agent image's base and tools) moved to versions at least 7 days old, from the deployed release plus the accepted upgrades, tested on this machine (install, typecheck and the tests the change affects, one app or package at a time, capped; a red test is rerun with and without the upgrade before anything is held), kept only when that passes (the next `update` builds a release with them; see Staying up to date); not scheduled with `updates.deps = "off"` |

**One cleanup at a time.** A request (the schedule, a full disk, the hub's button or preview) joins the one waiting or
running; a disk alert that arrives while one runs gets one more after it. A restart is never a cleanup's failure (it
goes back in line however often), and a failed one is dropped once a later one is asked for or runs. Sharing identical package files is the slow
part, so it comes last, after a trim, and is skipped for an agent where it finished in the last 6 h (a restarted run
goes on instead of starting over). It lists the files through `sort`, which spills to disk, and holds only the files of
one size and owner at a time.

**The janitor touches only what agentlab made**, found by agentlab's own labels and names, never by excluding other
names: containers labelled `agentlab.check` (checks) once finished 6 h, and `agentlab.rendered` (stacks) stopped for a
day that a newer container of the same service replaced or whose stack left the cluster (a stopped service of a stack
still in the cluster stays); networks labelled `io.agentlab.cluster` with this cluster's name, of an agent no longer in
it, once nothing is attached; dangling check volumes (`agentlab.check`, `agentlab-check-tests-*`), never a stack's
named volume; agentctl's temporary folders (`agentlab-template|objects|merge|peek-*`) untouched 2 days, never one with a
disk mounted in it. Inside each running agent (read from the host's `/proc`), an orphan (re-parented to the
container's init and not one of supervisord's programs) is stopped with what it started only when it is a test run, a
headless browser or node/bun, has lived 2 h, runs as the agent user, and its folder is not a live or just-finished
chat's worktree (and, outside any worktree, no chat is running); when the agent's T3 or supervisord can't answer,
nothing is stopped. Zombies are reported (they go when their orphaned parent is stopped).

Between those runs the agent's own worker looks every minute at its orphans (`cleanup/utils/orphans.ts`) and stops one
whose whole tree sat idle for `JANITOR_IDLE_MINUTES` (10): a server, script or headless browser that no chat's session
started is idle under 2% of a core, anything else only at no CPU at all. One that listens on a port gets three times as
long, and never goes while a connection to it is open or just closed; one still carrying its chat's
`T3CODE_THREAD_ID` and listening is left to T3, which stops it when that chat ends. One whose working folder was deleted
goes at once unless someone is connected.

**What fills a disk between runs goes too** (`cleanup/utils/*.ts` has the constants). Everything here runs by rules with
no setting, except what removes or archives chats and their files. That is the agent's `chat_cleanup` setting
(`ChatCleanup`, contracts' `chat-cleanup.ts`), its owner's alone, on the agent's page under Chat cleanup (never an
admin's to see or set):

- for each kind of chat, keep, archive or delete, and after how many quiet days (1 to 365). The kinds: helpers
  (delegated tasks and subagents), reviews, PR watches (their setup and check chats too), companions' tasks, Docket
  board runs and mentions, other chats agentlab started (QA kits), and the person's own, with any nobody can place. A
  chat that fits several is the first of review, watch, run, task, other; a helper's is always a helper's.
- T3's leftover copies: on or off.
- the session files: on or off, their days for deleted and helper chats and for the rest, and the shorter time while
  storage is over 70 % full.

Everything is kept and off until the owner says otherwise, with suggested days filled in (helpers and reviews 7, the
rest 30; files 7, 30 and 14). Each kind is read on its own: a missing, unreadable or invalid one (days out of range, an
older setting's shape) is kept, and no update turns one on. The host asks the agent for the setting
(`runtime.chatCleanup`) before it touches a chat or a chat's file, the host agent's the same way; an agent that can't
answer, or is too old to have the call or answers in another shape, keeps everything, full storage and a manual run
included.

- _Session scratch._ Claude Code's per-session scratch (`<tmp>/claude-<uid>/<project>/<session>/scratchpad/`; T3 frontend
  builds put gigabytes of caches there): the host agent's in the host's `/tmp`, each agent's in its own `/tmp` (read through
  its init's `/proc` root, opened without following links). A session folder with nothing touched in it for 2 days goes;
  while the disk holding it is above 80 %, every folder in a session's scratchpad of 256 MB or more untouched for 6 h goes
  too. A session with a process working in it (its working folder, read from `/proc`) is never touched.
- _Leftover copies of chats._ To compact a Claude chat that waits on background work, T3 forks its session, compacts the
  fork and moves the chat to it later; a fork it never moves to stays in `~/.claude/projects`, as big as the chat. In the
  host agent's home and each agent's, with copies on, such a fork goes when all of this holds: T3 named it so ("T3 Code (background
  compaction)"), no chat of that T3 uses it (`runtime.sessions`, asked again just before) and no program runs it, it was
  last written over an hour ago, every message in it names one the original chat still holds, unchanged, and nothing else
  was said in it. Otherwise it stays until its days are up (below). A chat T3 meant to move there later compacts as usual instead.
  When T3 does move the chat to its fork, the session it left stays behind instead. It goes under the same switch once it
  is an hour quiet, unused and not run, and the chat's session holds every message in it (compared by what was said: each
  fork gives new ids) with no prompt left waiting. Its session folder stays when it holds more than records of model calls.
- _Old chats._ T3 keeps every chat for ever, so its database only grows. In the host agent's T3 and each agent's, a
  chat quiet for its kind's days is archived or deleted as that kind is set; one already archived is deleted where its
  kind says delete, and left where it says archive. A kept kind is not counted in a preview or a report. Quiet is counted
  from the chat's last change, run or message, so archiving or unarchiving a chat starts its days again. A pinned chat is
  left. So is one whose work is not over: running or queued, waiting on the person or on a usage limit, snoozed, with a
  scheduled task, an open or watched pull request, a watch, Docket run or companion task still going (an open pull
  request alone keeps no review's chat); a helper stays while any chat above it is such a one. Where the companion's
  database can't be read, its chats stay, and while T3 can't be read, all do. T3 deletes a chat together with its
  subagents and side chats, so a chat is deleted only once every chat under it is deleted too: one that is kept or only
  archived holds it, and so a person's chat goes only where their own chats are set to delete. T3 archives a chat
  together with its side chats, and refuses while a delegated task of it runs, so a side chat that must stay, or a running
  task, holds the archiving. Archiving a helper's chat is the same as any chat's: it leaves the list, its queued runs are
  canceled and its sessions stop.

  The host asks the Accounts app (`runtime.retention`), which acts through T3's own `thread.delete` and `thread.archive`,
  never its tables: one chat at a time with a short gap, each judged again right before, at most 300 per agent in a run,
  stopping at T3's first failure or slow answer (`features/cleanup/utils/retention.ts` has the rule). A preview lists the
  counts by kind and why the rest stays, and changes nothing. T3 deletes no worktree for a deleted chat (agentlab leaves
  its `worktreeOnDelete` off); the worktree cleanup keeps any with unsaved work.

- _Old chats' files._ T3 keeps the text of every chat it has; Claude's and Codex's own files of it (`~/.claude/projects`,
  `~/.codex/sessions`) are what lets the chat go on. They go only with session files on (what Claude Code writes
  beside them, below, goes either way). The agent's T3 says whose chat each session is
  (`runtime.sessions`; while it can't say, none goes), in the host agent's home and each agent's: a chat a person started,
  and an archived one, keeps its files as long as T3 has the chat; those of a helper's chat (a delegated task, a subagent)
  and of a deleted one go their days after anything in them was written, the rest after theirs, and in an agent whose
  storage is at 70 % neither waits longer than the shorter time (the host agent's storage is the machine's: its files have
  no shorter time). Claude's memory notes
  (`<project>/memory/`) are never touched. Claude Code would delete every chat's file after 30 days itself, so agentlab sets
  its `cleanupPeriodDays` to 3650 where the person set none (`agent-config chats`, `apply` for the host agent) and removes
  what else Claude Code would have (`session-env`, `file-history`, `plans` and so on) after 30 days.
- _The host agent's T3 worktrees_ (`<home>/.t3/worktrees/<project>/*`) by their branch's PR, asked of GitHub with the host
  agent's own `gh` login (`gh pr list --head <branch> --state all`): an open PR keeps its worktree; a merged or closed PR
  lets a clean worktree (no changes, no commit the PR does not hold) go once its chat was quiet for a day, instead of 7
  days; unsaved changes whose PR is merged go after 3 days untouched, kept first as `refs/agentlab/removed/<name>` in its
  repository; a branch with no PR, or with changes or commits nowhere else, is reported ("kept: why"), never removed.
  Removal is `git worktree remove` then `git worktree prune` through the main checkout. When `gh` can't answer, git alone
  decides: a HEAD that `origin/main` holds counts as merged (clean ones only), a branch whose remote branch is deleted as
  closed. Agents' own worktrees keep their rule (idle and nothing unsaved, `agent-worktree-remove`, inside the agent).
- _Docker, on the host_, while its disk is above 80 %: BuildKit's cache and untagged images unused for 24 h are pruned
  (the cap's prune of agentlab's builder and images runs on every run, as before).
- _Temporary folders_ in `/tmp` made by agentctl (`agentlab-template|objects|merge|peek-*`) or the package sharing (`agentlab-dedupe-*`), by a release's check runs
  (`agentlab-release-run-*`) and by the hub tests (`hub-test-*`), untouched 2 days, are removed unless a disk is mounted in
  one or a process is working in it.
- _Browser caches_ of an agent's own browser (`~/.chrome-profile`) and of T3's: pages and compiled scripts untouched for 14
  days go, by the names Chromium gives cache entries, so nothing else in a profile (sign-ins, site data) can match. The
  agent's own browser also keeps each of these caches under 256 MB itself (`image/playwright-mcp.json`).
- _Blood's builds_ (`~/.cache/blood`): while the storage fills up, a checkout's build unused for an hour and compiled objects
  unused for 10 hours go; otherwise after 14 days, as other caches.
- _A companion's package downloads_ (`<data>/bun-cache`) go at its next start on the image's own packages
  (`companion-launcher.ts`): only a checkout with another `bun.lock` installs from them.
- _The T3 frontend's builds_ keep the one `current` serves and the one before it, and the build script's cache keeps only the
  built tag's last two outputs (`build.service.ts`, after each good build): the T3 checkout and its packages are fetched
  again when the overlay or the T3 version changes. The janitor has nothing more to do there.

Each of these is one line in the run's report with its size ("host agent: removed 14 scratch folders of finished sessions
(13.0 GB)"; "host: Docker: removed build cache (3.2 GB)"), never a file's name or a chat's words.

Each run, with every thing cleaned, left alone or failed and why, is kept in `<data>/hub/watch/cleanup.json` (the last 30, plus the last dry run)
and shown on the hub's Cleanup page (admins), where another person's worktree is only "a worktree". While a cleanup
runs, its job's progress names the step it is on ("Checking demo's processes…") and the page shows it.

## Logs

Where each log is, for a host log shipper (all JSON lines unless noted; all on the host):

| What                     | Where                                                                                                                                       | Kept                                                               |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Admin audit log          | `<data>/audit/gate/admin-access.jsonl` and `<data>/audit/hub/admin-access.jsonl` (see "Edge: two passes")                                   | until you rotate it; never trimmed by agentlab                     |
| Edge access log (opt-in) | `<data>/logs/edge/access.log`, with `[cluster] access_log = true`; no headers (no cookies, no `Authorization`) and no request path or query | until you rotate it; `docker kill -s USR1 <edge>` reopens it after |
| Every container's output | Docker's `json-file` logs, `/var/lib/docker/containers/<id>/<id>-json.log` (text lines); `docker logs <container>`                          | 3 files of 10 MB per container (`rendered`'s `LOGGING`)            |
| Agent processes          | `<agent path>/home/logs/*.log` (T3, terminal, Docker, supervisord), text                                                                    | as the agent keeps them                                            |
| Companion                | `<agent path>/workspace/.companion/<name>/logs/companion.log`, text                                                                         | rotated                                                            |
| Activity page's events   | `<data>/hub/watch/events.jsonl`                                                                                                             | the last 1,000 events                                              |
| Host services            | the journal of `agentlab-watch`, `agentlab-throttle`, `agentlab-queue`, `agentlab-firewall` (`journalctl -u <unit>`)                        | journald's own limit                                               |
| Updates                  | `<data>/state/update.log`                                                                                                                   | as `agentctl update` writes it                                     |

The edge's access log keeps the client address (`X-Forwarded-For` when there is one), host, method, status, duration
and the router's name (which tool of which agent: `<agent>-terminal`, `<agent>-t3`, `hub`), so a request can be told
without its path, which Traefik joins to the query string where sign-in codes and pairing tokens travel.

## Reliability

Wherever agentlab runs, it stays up except for a power outage, and nothing it runs (an agent's build, a test suite,
an update) can take the host's other services down with it. Every safeguard below is agentlab's own: `setup` and
`apply` (so every `update`) install it, idempotently and shown by `apply --dry-run`, and `doctor` checks it.

**Memory budget.**

- `agentlab.slice` caps the agents together (`limits.total_memory`; `"auto"` keeps `limits.host_reserve`, 15% and at
  least 8 GiB, for the host).
  **CPU.**

- `cpus` (`[defaults]` and each agent) is a number, a hard cap (Docker's quota), or `"auto"`, no cap of its own. A config
  without `[defaults] cpus` keeps 4; `cluster.example.toml` says `"auto"`. `agentctl cpus set`, `agent set --cpus` and the
  hub's Manage agents page set it; a changed cap recreates the agent's container, once it is idle.
- **The host's services come first.** `agentlab.slice` has `CPUWeight` `[limits] agents_cpu_weight` (20), against the
  100 of `system.slice` (Docker's service containers, SSH) and `user.slice`, and an `AllowedCPUs` set that keeps
  `host_cpu_reserve` CPUs off the agents together: the highest-numbered online ones, whole CPUs (a fraction rounds up),
  `"auto"`: one on a host with 4 or more, else none; `"0"`: none; the agents always keep at least one. It is a CPU set
  and not a quota: once jobs use up a slice's quota, every process in it, T3 and the host agent included, is frozen
  until the next period, whatever its niceness. `apply` rewrites the unit and reloads systemd, which changes the running
  slice without touching agents, and removes the `systemctl set-property` drop-ins (kept or `--runtime`) for CPUWeight,
  CPUQuota and AllowedCPUs on it and MemoryLow on the host agent, which would outrank agentlab's own; `system.slice`'s
  weight is never touched. `doctor` compares the slice's `cpu.weight`, `cpuset.cpus` and `cpu.max` with the config.
  Inside the slice agent containers weigh 100 each (the host agent `[host_agent] cpu_weight`), so busy agents split it
  evenly however many processes each runs.
- **Jobs give way to T3.** Inside an agent, T3 (with the Claude and Codex processes under it) runs at nice 0, the
  terminals at nice 10, and what runs for a chat at nice 19: everything a tool command starts, background commands included
  (`load-env.sh` renices the tool shell, `AGENT_TOOL_SHELL`, once per process tree), every Chrome (`chrome-gpu`), the
  Docker engine with its containers, the Android emulator, and admitted heavy commands. agentlab's own programs keep
  theirs. No job is ever ended for CPU pressure.
- **One core stays free of jobs.** Niceness orders who runs, but a container at its CPU limit is frozen whole, T3 with
  it. So the same places that renice a job also pin it (CPU affinity, which children inherit and by which `nproc`, Go,
  Rust and Node size themselves) to one core fewer than the container may use: its `cpu.max`, else the CPUs it is
  allowed. `image/agent-job-cores` is that rule's one place. Agents start their set at different cores, each the same one
  after a restart. With fewer than four cores (at two, jobs took twice as long), or without `taskset`, nothing changes. The price is that jobs alone no longer use the
  whole limit. `scripts/job-cores-bench.sh <image>` measures both sides.
- **Reviews first.** What a review's chat and the chats it started run is at nice 14 instead: three times the CPU of
  another chat's job while both want it (nice 19), still behind T3 (0), and no change when no review runs. `load-env.sh`
  asks `agent-in-review` (the Accounts app's review mark, kept per chat in `/tmp`) and sets `AGENT_REVIEW` and
  `AGENT_JOB_NICE` for the throttle and Chrome; a review's `qa-browser` scripts have Chromes of their own (ports from
  9353). Containers keep the Docker engine's nice 19: a chat cannot raise them without privileges.
  `scripts/review-priority-bench.sh <image>` measures it in a throwaway container.
- `qa-browser`'s Chromes are each kept by a Playwright server (`image/qa-server.ts`, `launchServer` on 127.0.0.1 with a
  random path), with the debugging port open beside it. `check`, `shots` and scripts that use `QA_BROWSER_SERVER` connect
  with `chromium.connect`, about a third faster than over the port. `page` and older scripts stay on the port. Without a
  server, or when the two Playwright versions differ, everything falls back to the port and says so.
- agentlab's own parallelism inside an agent follows its CPU cap: `qa-browser`'s slots (from `cpu.max`, since `nproc`
  counts the host's), and the checks, shots and `sweep` tabs run at once, with the former numbers as the most.
- The throttle broker also holds heavy jobs on CPU pressure: while `/proc/pressure/cpu` `some avg10` is above
  `[limits] throttle_cpu_psi_max` (80) and a heavy job runs. Light jobs pass, and the longest wait is unchanged.
- It also admits heavy jobs by cores. It learns the processors each command keeps busy (processor time over run time,
  children included, the most of its last few runs; 1 until measured), and starts one only while it fits in its agent's
  job cores beside what that container keeps busy now (running jobs, dev servers, browsers) and what its running jobs are
  still expected to take in their first 30 seconds (an older one, such as a dev server, counts for what it uses now).
  Only while another heavy job of that agent runs; light jobs pass. A job waits for cores no longer than it usually runs
  (a minute until timed): past that, sharing them costs it less than waiting. Memory still holds it.
- Memory peaks and cores are learned per command, repository and folder inside it, so every worktree of a repository
  shares what was measured, and runs of single test files share one entry. A command on a file it never ran on (a lint
  of a new file) is judged by its runs on other files of that repository. A light job (little memory, or most of its
  last runs ended within 15 seconds) passes the processor, cores, disk-pressure and gap rules, and nobody gives way to
  an open dev server that sits idle.
- **Heavy programs are learned.** The shim queues a fixed list of tools (its `TOOLS` line) and whatever the broker
  learned is heavy in that agent: a program the memory guard had to end there (`memguard.jsonl`: the program's name,
  never a shell, an interpreter or an agent's own). The broker keeps them per agent in `<data>/hub/throttle/learned.json`
  and publishes each agent's names into its spool; `agent-shim-sync` links a shim for each one installed, also in
  `~/bin` or `~/.<tool>/bin`. Every call queues, by the program's learned peak until that command is measured, except
  `--help`, `--version`, watch modes and plainly light subcommands (`login`, `status`, `list`, `lsp`, `serve`, `dev`,
  …); a call inside an admitted job passes. One with no kill or heavy run for 14 days is forgotten. There is no page for
  the list: the owner keeps one out for good by setting `"off": true` on it in `learned.json`. Not covered: a call by
  full path (`/path/to/program`, which never looks at `PATH`), a program installed only inside a project, and one a
  runtime runs as a script (`node tool.js`).
- A review's waiting jobs go ahead of other chats' (in every agent) until one of those has waited 2 minutes, when it
  takes its turn among them. Processor and disk pressure and the cores rule hold a review's job only while another
  review's job runs, so at most one starts past the limits for what other chats cause.

**Services and containers.**

- Every service container agentlab runs (hub, gate, edge, Docket, channels, t3-frontend, a companion and its queue, File
  Browser, the bridges) has `mem_limit: limits.service_memory` (2 GiB by default). It is a guard that stops a runaway
  service taking the host down, never a size for normal use, so it sits far above what a service uses: a service that
  hits its ceiling has a leak to fix, and a service cut short by a low cap would fail the people who depend on it.
- Each agent container has `memswap_limit` equal to its memory: no swap. At its limit the kernel ends a process in it;
  with swap it would push the whole host into a stall first.
- Each agent container has `pids_limit: limits.agent_pids` (16384 by default; `0` leaves it off): processes and threads
  together, counted over everything inside it (builds, Chrome, the emulator, its own Docker). A fork bomb stops there
  instead of at the host's own limit. A busy agent measured peaks near 2,100. An existing agent gets it when
  its container is next recreated (`agentctl update` waits for a busy agent as for any other change).
- `system.slice` keeps `MemoryLow=6G` (`/etc/systemd/system/system.slice.d/50-agentlab-memory-low.conf`), so Docker
  and the host's own services (a media server, Coolify) stay in memory while the agents are squeezed. `apply` replaces
  a `systemctl set-property` drop-in from before, which would outrank it.
- Every transient unit agentlab starts has `Slice=agentlab.slice`, a `MemoryMax` and `MemorySwapMax=0`: agentctl's
  jobs (4G), the storage scan (1G), disk conversions, the dependency checks' sandbox (6G), and the host agent's
  restart hand-off. `tests/arch/units/unit/units.test.ts` keeps a new one from going uncapped.
- Every container agentlab's check scripts start (`scripts/check.sh`, `apps/web/test.sh`) joins `agentlab.slice` with
  `--memory 6g --memory-swap 6g` on an agentlab host. The host agent's `docker` (`bin/docker` in its folder, first on its
  PATH, generated by `apply`) adds `--cgroup-parent=agentlab.slice --memory=6g --memory-swap=6g --oom-score-adj=800` to
  every container it runs; a later `--memory` of its own still wins.
- The host gets compressed RAM swap: `agentlab-zram.service` runs `/usr/local/sbin/agentlab-zram` at boot, a zram
  swap of a quarter of the RAM (at most 8 GiB; zstd, else lz4, lzo-rle or lzo), priority 100 so it fills before any
  disk swap, with `vm.swappiness=100` and `vm.page-cluster=0`. A zram swap already on is left as it is. It's for the
  host's own services: agentlab's units and check containers never swap (above), and earlyoom acts at 8% free
  memory however much swap is left. `apply` replaces a hand-made `homelab-zram` service; `doctor` reports the device
  it finds in `/proc/swaps`, its size, algorithm and what it holds, and fails when the swap is off or not ours.
- On WSL the same script sets `vm.min_free_kbytes` to a thirty-second of the RAM, at most 512 MiB. Every connection
  Windows opens into WSL needs a free 512 KiB block; with the kernel's default (45 MiB) a full file cache leaves none,
  `wsl.exe` times out although everything inside runs. `vm.watermark_scale_factor=200`
  and `vm.compaction_proactiveness=90` keep free memory in blocks that large: the reserve alone splits into small ones.
  Under load that isn't enough, so on WSL the memory guard (below) also reads `/proc/buddyinfo` every 5 s and, under 64
  free 512 KiB blocks in the DMA32 and Normal zones (a session takes a few), writes `vm.compact_memory` in the
  background, at most once per 120 s, logging one line with the count before and after.
- Heavy checks (full test suites, the browser suite) run on CI, not on the serving machine.

**Before the kernel's OOM killer.** earlyoom (`/etc/default/earlyoom`, agentctl's) ends a runaway at 8%
free memory (SIGTERM; SIGKILL at 5%), however much swap is left, preferring agentlab's tools (bun, node, vitest, browsers, claude, tsc) and never touching systemd,
Docker, containerd, the data stores, Coolify, sshd, tailscaled or a media server.

**One runaway job never stalls the server** (`agentlab-memguard.service`, the bash script
`apps/agentctl/src/features/safeguards/utils/memguard.sh`). Docker inside an agent cannot limit memory (rootless, no
cgroup delegation: `docker run --memory` does nothing), and a cgroup at its `memory.max` can reclaim for minutes
without the kernel killing anything. So the guard looks every 5 s at the `docker-*.scope` cgroups and the host agent's
unit in `agentlab.slice`. It runs when memory is short: bash builtins only, `OOMScoreAdjust=-1000`, `MemoryMin`.

- A **job** is the processes of one of those cgroups that share a session id: Claude's and Codex's tool commands each
  start a session, and so does each nested container. Its size is the sum of their anonymous memory.
- A build run (`AGENTLAB_BUILD_JOB` in its environment) is one job in a container of its own: that container's limit is
  its cap, and the guard neither ends it for its share nor splits it. A stall can still end it.
- A job over `[limits] job_memory` (`auto`: a third of the agent's `memory.max`, at least 4 GiB, never above it; `0`:
  no cap) gets SIGTERM, and SIGKILL 5 s later. With `auto` only while memory is short, so a big but normal job (a type
  check, a linter) runs: when anonymous and shared memory is above 85% of the agent's or the slice's `memory.max`, or
  the host has under 10% available. That is looked at every second, and one job is ended at a time. A size is a hard
  limit.
- A cgroup whose `memory.pressure` `full avg10` is above 40 at 3 checks in a row loses its biggest job. When the whole
  host's is above 50, the biggest job of a cgroup holding at least a quarter of the host's RAM is ended. A stalled
  cgroup holding under an eighth of its limit is waiting for memory others filled, so the biggest job among those holding
  more is ended instead. A job under 512 MiB is never ended for a stall: it gives nothing back. After any kill
  neither check acts for 30 s. Jobs are chosen by memory, never by `oom_score_adj`.
- A process that cannot finish dying gets 3 GiB more for up to 10 s on every limit in its way: its container's
  `memory.max` and `memory.high`, and the slice's above them (one big agent's limit is the slice's own). All old values
  are written to `/run/agentlab-memguard` first, and put back after it, when the unit stops, and at its next start;
  a value changed meanwhile is left.
- Never ended: init, supervisord, Docker, containerd and its shims, sshd, T3, Claude, Codex, agentlab's programs and
  data stores. These are recognised by the process's name (and its path for agentlab's), which a process can set itself:
  the guard is against accidents, not a security boundary.
- Each kill is a line in `<data>/hub/watch/memguard.jsonl` (the program and script, never other arguments). The watcher
  tells the agent in the job's T3 chat (`T3CODE_THREAD_ID`) while that is open, else (a helper's, archived or gone) as
  any notice, and says so when the same command is
  ended again within 30 minutes. Each `memory:job:<agent>` incident shows in the hub without a push; three jobs of one
  agent ended within 30 minutes add one `memory:job:<agent>:often` incident, pushed once while that goes on.

`apply` replaces a hand-made `homelab-memguard` service; `doctor` checks the unit and its settings.

**T3 stays in memory while jobs fill it.** The pool sits at its limit with swap used up once jobs fill it, and pages of
T3 and the chats' Claude processes (their program files and heaps) were then reclaimed and read back all the time, which
froze T3 for seconds. So the memory guard splits each agent's container (one whose processes have `AGENT_ID`) into two
cgroups under `docker-<id>.scope`, from the host (inside, `/sys/fs/cgroup` is read-only):

- `agentlab-keep` holds what the container starts with: init, supervisord, T3, Claude, Codex and agentlab's programs.
  It and the scope have `memory.low`, a quarter of the container's limit and at most 4 GiB; the scope too, because the
  slice's reclaim honours a child's reserve only up to its parent's. A reserve ends nothing earlier.
- `agentlab-jobs` holds the jobs. Every second the guard moves there the processes of `keep` niced 10 or more (tool
  shells, Chrome, the Docker engine, terminals; never T3, Claude or Codex, even started from a terminal); what they
  start afterwards is born there. It reads a process's niceness on its first 5 looks and all of them again once a minute.
- Only the memory controller is on: with the CPU controller, niceness would no longer order T3 against the jobs. Both
  halves get the scope's `memory.max`, since programs (Node, Bun, Java) size their heaps by their own cgroup's, and no
  tighter one: a job is never ended earlier than in one cgroup.
- A restarted container starts unsplit and is split again. Memory charged before a split stays with the scope, so an
  already running container gains as its pages are read in again. Inside, `/proc/self/cgroup` reads `/agentlab-keep` (or
  `-jobs`) while `/sys/fs/cgroup` still shows the whole container.
- Where the split cannot be made (cgroup v1, no memory controller, a runtime such as Sysbox with cgroups of its own in
  the container), the container stays as it was, and a failed split is logged once.

The host agent's unit has `MemoryLow`, an eighth of the pool and at most 2 GiB, from a drop-in, so it applies without a
restart. `scripts/memory-split-bench.sh <image>` measures the CPU set and the split in throwaway containers.

**Everything restarts itself.**

- Every rendered stack's services are `restart: unless-stopped` (`render.test.ts` checks every service of every
  stack), so a Docker or host restart brings them back.
- The always-on host units (`agentlab-queue`, `-throttle`, `-watch`, `cloudflared`, the host agent) are
  `Restart=always` with `StartLimitIntervalSec=0`: systemd never gives up on them. All are enabled at boot.
- `agentlab-autoheal.timer` runs `/usr/local/sbin/agentlab-autoheal` every minute: a container whose health check has
  failed 6 times in a row is restarted (Docker never does that by itself), logged to the journal with its last health
  check's output and recorded in `<data>/hub/watch/autoheal.jsonl` for the alerts. An agent's restart ends every chat in
  it, so an agent waits for 60 failed checks; and nothing is restarted while the server stalls (below), since a restart
  clears no frozen process. `apply` replaces a hand-made `homelab-autoheal` timer.
- **The server stalling under its VM** (a provider's memory balloon taking pages back, processes frozen in D waiting on
  the hypervisor) is none of agentlab's doing. Each alert look reads `/proc/vmstat` (`balloon_inflate` against
  `balloon_deflate`), the hung-task count (`hung_task_detect_count`, else the kernel log), agentlab's processes in
  uninterruptible sleep with their `wchan`, and the memory and I/O pressure (`packages/core/src/stall-rules.ts`). A
  balloon taking over 200 MB a minute, a process frozen for 3 minutes or a hung-task warning is one `memory:server-stall`
  incident: one alert ("The server is stalling ... contact the provider; a reboot clears frozen processes") with the
  numbers, one note when it clears. The last verdict is `<data>/hub/watch/stall.json`, which `agentctl status`, `doctor`
  and the autoheal script read.
- An update never stops a whole agent for a reload: a program that will not stop (`supervisorctl restart` past 120 s)
  gets its container restarted only when no T3 turn runs in it (or with `--resume`), logged with the reason; else the
  agent is left, the rest of the update finishes, and the update ends failed naming it and `agentctl update --resume`.
  Every `docker exec` of a reload is bounded (30 s). The scan and budget units end after their time (`RuntimeMaxSec`)
  and are killed 30 s later, and agentctl's units 60 s after a stop.

**Alerts reach the admins before things die** (Bark, on each admin's iPhone). Every 15 s the watcher reads memory
pressure (`/proc/pressure/memory` some avg10 ≥ 20% or full ≥ 5%, or under 10% available, for 2 minutes), new autoheal
restarts, containers of known stacks down for 5 minutes (one stopped on purpose is not), and, with
`[alerts] watchdog_log` (on WSL agentlab's own watchdog's `watchdog.jsonl` unless set), the freeze watchdog's restarts. Each incident (`memory`, `memory:<container>`, `autoheal:<container>`,
`services:<container>`, `watchdog`, `memory:job:<agent>` and its `:often`) is an XState machine (ok → pressure → alerted → clearing → recovered → ok) kept in
`<data>/hub/watch/alerts.json`: entering alerted writes one notice, entering recovered one recovery note, repeats stay
quiet.

The host-wide PSI also counts tasks a cgroup's own limit holds back, so when it crosses, the watcher reads every leaf
cgroup's `memory.pressure` under `/sys/fs/cgroup`. A cgroup that stalls while it (or a parent) sits at its own limit
(`memory.current` ≥ 95% of `memory.max`, or above `memory.high`) gets its own `memory:<container>` notice ("sara's
File Browser is at its 2 GB memory limit"), shown in the hub, never pushed, with no recovery note. A group at its limit
with an agent under it at its own limit is that agent's notice alone. When those
cgroups hold at least 75% of the stall, it is not host pressure and "Memory pressure high" stays silent; otherwise, or
under 10% available, the host alert goes out time-sensitive, naming the top three stalling cgroups and saying earlyoom
stops the largest runaway if free memory falls to 8%.

The host API serves the notices (`GET /api/host/alerts`); the hub sends each once as a `bark` job to every admin whose
phone is linked, not muted and has that kind on (Notifications page, all on by default; a notice marked `silent` goes to
none), keeping its place in
`hub.db` (what was sent) so an alert raised while the hub was down still goes out, but nothing older than 30
minutes on a first start.

**Backups** run nightly by default (`[backups] enabled = true`); `doctor` warns when the newest is two days old. Each database is copied with `VACUUM INTO` by a child of its own, under a `.tmp` name that becomes the database's name only when the copy is whole. A copy may take as long as its file keeps growing, up to an hour; one that stops growing for 5 minutes is killed as hung, and a failed copy leaves no file. Host jobs that failed the same way are one row on Needs you, with the count and the first date; a good backup clears the failed ones. Each set also holds `<data>/secrets`, `<data>/state` and `<data>/bark`, folders 0700 and files 0600 (links are skipped). Every set is root's alone: each run makes its folders 0700 and its files 0600 whatever the copies came with, and closes earlier nights' sets (0700) too. The Secrets page keeps a changed secret's last 5 values in `.versions` of its folder (0700; the backup copies it with the folder); deleting the secret deletes them, and the hub removes at start the copies an older hub kept of secrets it deleted. A set made before a delete holds the value until it passes `keep_days`.

**Encrypted backups** are optional: `[backups] recipient` is an age public key (`age1...`, checked at config load; empty is the default and changes nothing). With one, a night's set is built in `<data>/backups/.work` (root's alone, removed when the run ends, even on failure, and at the start of the next run if a run was killed) and written as one `<YYYY-MM-DD>.tar.age` (0600): the folder's tar streamed into `age -r`, so no plaintext tar is written, and the private key never needs to be on the host. One file per set keeps `list`, `prune` and the size cap as they are (a set is a name in the folder and its bytes; `prune` and the cap remove the file as they removed the folder, plain and encrypted sets side by side), and hides the file names inside; `list` shows an encrypted set's date and size but not its agents (it is not opened). A night that cannot encrypt (no `age`, a failing `age`) fails whole: no plain set is made in its place. `age` comes from apt: `host/install/17-age.sh` installs it only when a recipient is set (`agentctl install`); `doctor` warns when a recipient is set and `age` is missing. `agentctl backup restore <date> <agent> --identity <file>` decrypts the set into the work folder, takes only that agent's members out, and removes the copy when it is done; an encrypted set without `--identity` is refused with that message, an unencrypted set restores as before.

**Off-box copies** are not agentlab's job: an admin's rclone or restic job reads `<data>/backups`, and should ship the sets already encrypted (set a recipient) rather than encrypt them anew, so the data is never off the host in plain form; an old plain set stays plain until it passes `keep_days`.

**Safe updates.**

- `agentctl update` never deploys during heavy work: agentlab's transient units in `agentlab.slice` (host jobs, the
  dependency checks' sandboxes, conversions), or a host short of memory. A scheduled run waits up to 2 hours, then postpones to its next run; by hand it refuses unless
  `--force`. `update --dry-run` says what would hold it. The storage scan never holds an update: it is read-only and
  the watcher starts it again when its breakdown is stale, so a deploy stops a running scan.
- Once a deploy is verified (agents healthy, host units active, core and Docket services up, each started at least 30 s
  before; only those the deploy restarted are waited for), its release
  is linked as `/opt/agentlab/releases/good`. A deploy that fails or comes up unhealthy puts the previous agent image
  back, re-links `current` to the last good release and runs that release's `apply`; the failed release goes into
  `releases/held`, and the launcher doesn't build it again until the commit or the dependency overlay moves on.
- **Code runs from the release, not the image.** The gate's, hub's, Docket's and channels' images hold only Bun (and
  the gate's user); they change only with their Dockerfile or the Bun version. Each stack mounts
  `/opt/agentlab/releases` read-only and starts its program from `releases/current` (the hub's web app is built into
  the release, `apps/backend/static`). After the launcher switches `current`, `update` restarts, in place and side by side,
  each service whose code key (a hash of the files it runs, `reload.ts`) moved since it last started, each behind its own
  health gate (up, healthy and steady for a few seconds): the container is never recreated, so it needs no Coolify
  deploy. A failed gate rolls `current` back and restarts the same services onto the release before. A release built
  before this layout has no `.layout` marker; going back to one runs the old images and `apply` as before.
  An agent's container mounts the release too (layout 3, which also builds the agent commands into `bin/`): the Accounts
  app is `/opt/agentlab/app` and each command in `/usr/local/bin` links to its bundle, so the agent image holds neither;
  a code deploy restarts only the supervisor programs whose files changed (Accounts, the worker, the shim sync, the
  Docker proxy), in every agent side by side, and T3 and the chats keep running. A command's key is what its bundle
  was made from (`bin/.commands-key`), not its bytes: a bundle holds the path of the release that built it. An agent not recreated since the mount
  came (busy) keeps its own code until its update. A companion's code is its checkout, to which `update` merges the
  template and restarts it (every companion side by side, after the services they reach have restarted); its image
  holds only the dependencies, so it is rebuilt only when the template's manifests or lock change.
- An update that changes nothing costs seconds. Which images are stale is read from the files' hashes and one call to
  Docker (an image's label holds the hash of its inputs and build arguments), so a current image is never built or
  asked about again; the disk budget is the host watcher's last measurement while it is fresh (`STALE_S`), not a new
  `du`; and `apply` is left out when a full one already saw the same inputs (the files `apply.ts` reaches through its imports,
  `cluster.toml`, every rendered file, the images' ids, and this boot) within a day and every stack runs its images' newest builds
  (`<data>/state/verified/`; `agentctl apply` always runs in full, and so does the update after a day, a reboot or any
  change). Inside `apply`, one look at Docker's containers and image tags answers every stack's question, and the WSL
  task query (a PowerShell start) waits for a day or a changed script. The code in the key is what `apply` can run: the
  files `apply.ts` reaches through its imports (in agentctl and the packages), without the update's own steps (the
  in-place reload, the companion templates), so a change to the rest of agentctl, how a release is built (`release.ts`)
  or any other app leaves it out. `apply` names its phases that took a second or more, on the update's step line. When
  `apply` does run, the host's unit steps (Valkey, the units) and the host agent are each left out while a clean run
  saw the same inputs (the steps' scripts, variables and templates, the units, Valkey's version and the host agent's
  settings, rendered files and installed files) within a day and the units run, enabled and active (two `systemctl`
  calls); the host agent then only restarts its Accounts when a release was switched since it started, and the T3
  projects, the code index and the mounts a container can write are looked at again by the next full run or the
  doctor. The code-index survey asks the image, every agent and the host agent at once.
- A release the launcher builds installs from a Bun cache of its own (`<bun root>/cache`, `AGENTLAB_BUN_CACHE`), not the
  caller's home, so a deploy run by the watcher's systemd unit installs warm (about 3 s instead of 28 s); it is
  dropped above 2 GB, and the launcher prints where its time went. One update runs at a time, from the launcher through
  its end: the hand-over to the pulled code and a rollback's re-run take the lock their parent holds, never a second.
  A release takes what the previous one built when its inputs (a hash) did not change: the companion template, the web
  app and each agent command (by the files its entry imports) copy the last release's, so a code-only release spends its seconds on the install
  alone, from the warm cache; a lock change downloads only the packages it changed. The summary of an update counts from
  when the launcher began (`AGENTLAB_LAUNCHED`), so the build of the release is in the time it says.
- A build that died on its way (a cancelled export, a builder that went away) is the machine's: it runs once more, from
  its cache, and holds no build pin; only a failed Dockerfile step (or a missing base image) blames the pins. An image
  build's limit is an hour, and its progress line says the Dockerfile step it is at.
- A companion whose agent restarts (a reload or a recreate) logs the agent going away and coming back once each, at
  info, and its ticks wait quietly; an agent gone longer than five minutes is an outage and warns again.
- The update's lifecycle (checking → waiting → deploying → verifying → done, or rollingBack → rolledBack | failed,
  plus held, refused and postponed) is an XState machine; its state and steps are in `<data>/state/update.json`.
- Its output is a line per step with a short result and how long it took, and a closing summary with the total (`rollback armed` only when a last good
  release was there to go back to); the running step has a spinner in a terminal. Warnings and failures print in
  full; the details go to `<data>/state/update.log`, or to the terminal with `--verbose` (or `AGENTLAB_VERBOSE=1`).

### Linux and VM hosts

systemd pets the hardware watchdog (`/etc/systemd/system.conf.d/50-agentlab-watchdog.conf`: `RuntimeWatchdogSec=30s`,
`RebootWatchdogSec=10min`), so a hung kernel reboots instead of hanging; a machine without a watchdog device gets
`softdog`, loaded now and at every boot (`/etc/modules-load.d/agentlab-softdog.conf`). `doctor` checks it. The host
units are enabled at boot, so the cluster comes back by itself.

### Windows + WSL hosts

WSL has no watchdog device, so `apply` leaves systemd's watchdog alone there; the Windows side covers it.

Linux's file cache counts as the WSL VM's memory on Windows until it's dropped, so on WSL (only) `apply` installs
`agentlab-cache-trim.timer`: every 15 minutes (from 10 minutes after boot) `/usr/local/sbin/agentlab-cache-trim`
gives back cache while it's above 8192 MB, the least used first and at most 3072 MB a run (through cgroup
`memory.reclaim`; a kernel without its `swappiness` drops the whole cache), and appends `<date> cache <before> MB -> <after> MB: released <n> MB` to
`/var/log/agentlab-cache-trim.log` (the last 1000 lines are kept). It replaces a hand-made `homelab-cache-trim` timer.
`doctor` (`cache-trim`) reports when the trim last ran and its exit status, from systemd, and the last release in the
log; it fails when the timer is off, the last run failed or is over 30 minutes old.

Windows has to start WSL and notice when it freezes, so with `[cluster] wsl_autostart` (the default) `apply` (or
`agentctl wsl setup` alone) installs two Windows scheduled tasks in `\agentlab\`. Their scripts are generated from
`host/wsl/*.ps1` with the `[wsl]` settings on top into `C:\ProgramData\agentlab` (the system drive: there the moment
Windows boots); `--dry-run` prints each script's diff. Registering them to run at boot whether anyone signs in (S4U,
highest) needs Windows admin, so the first apply runs from a WSL terminal opened as administrator; without it they
fall back to starting at sign-in, and doctor says so. The folder takes writes from Administrators and SYSTEM only, and
WSL has admin rights only when the elevated boot task started it. An apply from a WSL without them keeps going: it
cannot write the scripts, so the tasks keep running the ones they have, and apply and doctor (`wsl-scripts`) say the
scripts are out of date and how to fix it: restart WSL through the boot task (`wsl --shutdown`, the elevated task starts
it again) and apply once more, or apply from a WSL terminal opened as administrator. The folder is never opened to the
Windows user (Modify for non-admin writes): the boot task runs these scripts elevated, so whoever can edit them could
take admin rights.

| Task                | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentlab-boot`     | at startup: attaches `[wsl] vhds` (`wsl --mount --vhd --bare`), starts the distro, mounts and checks `[wsl] mounts`, then holds the distro up (a session printing a line into `boot.beat` every 5 s). Whenever WSL goes down it does it all again (backing off to 5 min while it keeps failing), with the newest `boot.ps1`. `boot.up` holds the time its keepalive started; log `boot.log`                                                                                                           |
| `agentlab-watchdog` | every 2 min (`[wsl] watchdog`): probes `wsl -d <distro> -u root --exec /bin/true` with a 60 s timeout; a missed probe counts only if `boot.beat` also stands still for 20 s; 3 misses in a row run `wsl --shutdown` (stopping the WSL service if that hangs) and the boot task brings everything back. It restarts a stopped boot task and leaves a disabled one alone (WSL kept down on purpose). When WSL answers but nothing writes `boot.beat`, it starts a session that does. Log `watchdog.log` |

**The WSL disk is capped**, so a leak can never fill the Windows drive: at `[storage] budget` plus `[wsl]
disk_headroom` (default `20G`: the OS and Docker's shared store, such as a media stack). Resizing needs the distro
stopped, so `apply` writes the size into the boot script and the boot task runs `wsl --manage <distro> --resize` before
it starts the distro, only when the virtual size differs, never below what ext4 holds plus 10 GiB nor below the vhdx
file's size (then it waits for the next compaction); every outcome goes to `boot.log`, and a failure still starts the
distro. **Compaction** (`wsl --manage <distro> --compact`) runs from the boot task's side in the half hour from `[wsl]
compact_time` (`"auto"`: an hour before the first of the backups and updates times) when agentctl asked for one, or
weekly: a cleanup that freed 10 GiB or more (the janitor, `agentctl storage clean`, the clean after a build or deploy)
trims and writes `C:\ProgramData\agentlab\compact.request`; the boot task trims, shuts WSL down, compacts, writes the
result to `compact.last` and resizes and starts the distro again; the watchdog leaves a stopped distro alone. **A
fixed-size disk** (`[wsl] disk_type = "fixed"`, a VHDX built at the cap with every block allocated, like a media
`.vhd`) is never resized or compacted: a resize would turn it dynamic again or fail and a compaction frees nothing, so
the boot task leaves it alone and drops compaction requests (it also treats any VHDX whose header says fixed that way),
and no cleanup asks for one; it changes size only by rebuilding it. `doctor`
checks the cap and the last compaction, and on every host that the filesystems holding Docker, containerd and the data
folder have room (warns at 80% used, fails at 95%).

The watchdog's states (PowerShell, so not XState; `wslhost.ts`'s `WATCHDOG` machine names the same ones and
`watchdogState` checks a saved state against it), saved as `<state> <misses>` in `watchdog.state`:

| State        | Means                                               | Next                                                          |
| ------------ | --------------------------------------------------- | ------------------------------------------------------------- |
| `ok`         | the last probe answered                             | `missing` on a miss                                           |
| `missing`    | `misses` probes in a row went unanswered (1-2)      | `ok` on an answer, `restarting` at 3                          |
| `restarting` | it ran `wsl --shutdown`; the boot task restarts WSL | `recovered` on an answer, `missing` if it freezes again first |
| `recovered`  | the first answer after a restart                    | `ok` on the next answer, `missing` on a miss                  |
| `blocked`    | a probe went unanswered but `boot.beat` still grows | `ok` on an answer, `missing` once the beat stops too          |

Every state but `blocked` itself goes to `blocked` on such a miss. A probe while the distro isn't running counts as
nothing (the boot task is bringing it back).

**Frozen, or only shut to new sessions.** A new `wsl.exe` session needs a new Hyper-V socket, whose 512 KiB ring
buffer fragmented memory can refuse while everything inside runs. The boot task's keepalive is a session opened
earlier, so its beat needs no new socket, on any networking mode and with no port; a hung kernel stops it. The watchdog
never restarts WSL while the beat grows. A new boot script takes effect when the boot task next starts; until then
there is no beat and misses count as before.

**Watchdog events.** Every firing appends one JSON line to `C:\ProgramData\agentlab\watchdog.jsonl`
(`wslhost.WATCHDOG_EVENTS`, `/mnt/c/ProgramData/agentlab/watchdog.jsonl` from WSL), which survives the restart:
`{"at": "2026-12-05T10:00:00Z", "kind": "watchdog", "action": "restart", "reason": "WSL did not answer 3 probes in a
row (about 6 minutes): no answer within 60 s"}`. `at` is UTC; `action` is `restart` (entering `restarting`),
`recovered` (entering `recovered`), `boot-task-started` (the boot task had stopped, so nothing kept WSL up) or
`blocked` (the third such miss in a row, once per spell). The host reads the file and alerts the
admins (Bark) once per `restart` or `blocked` line it hasn't alerted yet, the latter saying there is nothing to do;
`wslhost.watchdogEvents` parses it, skipping a half-written last line.

**Replacing hand-made tasks.** `[wsl] retire_tasks` lists a host's own Windows tasks that these replace. `apply`
registers agentlab's, starts `agentlab-boot`, waits (up to 3 min) for its keepalive so WSL stays up throughout, then
disables, stops and removes each old task and keeps the script it ran (its `-File`) and each of `[wsl] retire_files`
as `<name>.retired`; if the keepalive doesn't come up the old tasks stay. `agentctl wsl remove` (and `wsl_autostart =
false`) unregisters agentlab's tasks and deletes their scripts; logs and events stay. Doctor checks both tasks
(registered, enabled, at boot, the watchdog's last run and result), the scripts being current, the watchdog's state and
last firing, and that no retired task is left.

## agentctl commands

See [`apps/agentctl/README.md`](../apps/agentctl/README.md) for the full list (`agentctl --help`). In short: `setup` (the guided way:
questions or flags, cluster.toml, then everything below in order), `secret set|list`, `init`, `doctor`, `install`,
`apply [--dry-run] [--stack S]`, `agent add|set|remove|list|adopt`, `cpus set`, `instructions show|set|clear`, `companion create|connect|disconnect|remove`, `cloudflare setup`,
`backup run|list|restore`, `images build|pull`, `storage convert`, `disk list|peek|remove`, `builds share`, `wsl setup|remove`,
`status`, `config [edit]`.

`cloudflare setup` prints one line for every change it makes in the account (the Cloudflare client only reads by type;
`NetworkApi.write` is the one way to write, and takes the line's words), with before → after where it is short and people
only as counts, and `no changes` when nothing differed. `--dry-run` prints the same plan and sends only reads. Changes
`update` makes to Cloudflare go to its log like its other details (`<data>/state/update.log`).

`setup` finishes in one run: before it changes anything it checks name resolution (on the host and from a container on
a user-defined network), outbound HTTPS, Docker's version against Sysbox's, `fusermount3`, the sign-in backend at the
URL as written and `/etc/docker/daemon.json`, and stops at once, naming every problem it cannot fix (an outside
firewall, an invalid `daemon.json`). The rest it fixes itself, one log line each: Docker's `dns` merged into
`daemon.json` (other keys kept) with a Docker restart, a stopped Docker, Sysbox and `fuse3` installed or upgraded to
the pinned version, and the host agent's unit running before its T3 projects are added. Image builds use HTTPS package
mirrors, so port 80 is not needed. `doctor` reports the same checks (`apps/agentctl/src/features/setup/readiness.service.ts`).

Privileges: commands that change the host re-run themselves through sudo (`sudo -n` without a terminal or with
`--json`; refused → exit 2, `result.needs = "sudo"`; whether sudo allows it is asked of the launcher itself,
`sudo -n -l <launcher>`, so a sudoers that names only the launcher works). Run through sudo, the launcher
(`cli/agentctl`, which runs first, as root) refuses code or config the caller could change: a user whose sudo is limited
to a rule like `<user> ALL=(root) NOPASSWD: <checkout>/cli/agentctl *` chooses the command line, so the `--config`, the
checkout (the launcher, `.bun-version`, its `.git`), the releases and Bun folders and the package cache (`AGENTLAB_*`
when sudo keeps them) must be root's and closed to writes by group and others, with every folder above them (a sticky
folder like `/tmp` counts), links followed. A caller who has full sudo anyway (`sudo -l` shows a rule ending in `ALL`) is
not limited, and root without sudo (units, the host, a root shell) is never checked. The last `--config` wins in the
launcher as in agentctl, so the file it checks is the file agentctl reads. Such a rule needs sudo's default `env_reset`
(no `env_keep` or `SETENV` for agentctl), since `AGENTLAB_*` variables steer what agentctl runs as root. For a limited
caller the launcher sets `AGENTLAB_SUDO_LIMITED=1` (never set otherwise), and agentctl refuses a folder a command names
and writes as root (`disk remove --archive`, `host-agent setup --root`) unless it, or the nearest folder above it that
exists, is root's and closed to writes by others, as are the folders above it (`features/privileges/folders.service.ts`).
Read-only commands run as the caller: members of the `agentlab`
group read `/etc/agentlab/cluster.toml` (root:agentlab 0640); `<data>/rendered` stays world-readable because the
gate and hub (non-root users) mount it, and holds no secrets; `<data>/secrets` and `<data>/backups` stay root-only.

Every command takes `--json` (one object: `{ok, exit, error, result, changes, messages, warnings}`) and exits 0
(done), 1 (failed) or 2 (stopped for a person: a token, a login link, or `--yes`). Only `setup` at a terminal and
`secret set` ask anything; with `--json` setup takes every answer as a flag and names any that are missing. `AGENTLAB_CONFIG` or `--config` overrides the
config path. Destructive commands (`agent remove` without `--keep-data`, `backup restore`) print what they will
delete and need `--yes`.

## Staying up to date

Two layers, both of which never cut off a running T3 turn by default:

- **Inside each agent**, the `agent-worker` program's `update` schedule (in the agent's own queue) moves each CLI in
  the agent's home (Claude Code, T3, herdr, `gh stack`, Bun, Codex, Playwright MCP, mcp-remote, EAS CLI, TeamClaude;
  `apps/backend/src/features/toolbox/utils/tools.ts`) every `updates.agent_tools_hours` (env `AGENTLAB_UPDATE_HOURS`) to its newest
  release that has been out for 7 days (npm's publish time, or the GitHub release's), through `image/tools.sh`'s
  installers. Each is then checked (it reports that version, and runs); a failed check installs the version before
  again and holds the new one until a newer release is out. `~/.config/agent/tools.json` keeps the versions and
  holds; the hub lists the holds. Claude Code's own auto-updater is off (managed settings), so it moves only this way.
  `agent_tools_hours = 0` turns this off: no tool moves after it is installed (the entrypoint still installs a CLI
  that is missing, so a fresh agent gets its tools once), and the host agent's Claude Code does not update itself
  either (`DISABLE_AUTOUPDATER`).
  The CLIs use new versions on their next run. T3 is a server, so when the installed T3 differs from the running one
  (its binary path, `~/.t3/runtime/versions/<v>/t3`), only the `t3` supervisord program restarts, and only while no
  run in T3's database is in progress (no end time and a status other than
  completed/cancelled/failed/interrupted/rolled_back); a T3 that doesn't answer on its port within a minute of that
  restart goes back to the version before, held.
- **Third-party versions** (`versions.json`): every stack's images (File Browser, Traefik, cloudflared, Bark, GOWA,
  Valkey, Tinyauth) and what the agent image builds from (its Node base, git, ttyd, pctx and rtk-oss with their checksums:
  git's from kernel.org's list, ttyd's from its release's `SHA256SUMS`; an install whose own git or ttyd pin predates
  them builds as before until the upgrade offers that version again with its checksum). Host install steps never pipe a
  download into a shell as root: Tailscale and NetBird come from their signed apt repositories (`apt_repo` in
  `host/install/lib.sh`), Coolify's installer (which publishes no checksum) is downloaded whole before it runs, and the
  host agent's Bun is checked against its release's checksums, signed with the key in `cli/bun-release-key.asc`. The
  host's daily `deps-upgrade` moves each to its newest release 7 days old (the project's GitHub release date, Node's
  from nodejs.org; git's tag date), in the tag shape it runs (`2.0.2-stable` moves to `2.1.0-stable`, never a beta),
  once its registry has it (pinned by digest when it was); the next `update` deploys them. A stack whose pinned image
  changed is checked after its deploy (`apps/agentctl/src/features/updates/rollout.service.ts`): each changed service must come up (healthy,
  with a health check) and stay up 30 s without a restart. Otherwise the new version is held
  (`<data>/state/deps/rolled-back.json`, while the pin still names it), its data folder (File Browser's database,
  GOWA's store, Bark's) is put back from the copy taken before the deploy, and the stack runs the previous image
  again. Config files a new version reads are agentctl's renders (`apply` writes them), so they change with the code
  that needs them.
- **The WhatsApp bridge with events** (`apps/backend/docker/gowa`): upstream's GOWA image by its pinned digest with only
  the program replaced by a build of the same commit plus agentlab's event routes. Built with the other images when a
  WhatsApp channel exists (`agentlab/gowa:<version>-<hash of pin and source>`) and run in place of the upstream image,
  over the same volume. A build that fails changes nothing that runs; a new GOWA pin the patch no longer fits is held.
- **Our images** carry what they were built from (`agentlab.source`: a hash of the build arguments and of every file
  the image is built from: its Dockerfile, the workspace's install files and every member's `package.json`, the
  folders of the members it runs and those they depend on, and what else its Dockerfile copies;
  `apps/agentctl/src/features/stacks/utils/images.ts`), so `update` builds only the images a change reaches, at most two at a time, and
  deploys only their stacks; with nothing new it builds and deploys nothing. Each Dockerfile installs from the
  members' `package.json` alone, so a source change keeps the install layer cached. The agent image's system packages (gh, Chrome, Docker, Debian's fixes) are fetched afresh once a week
  (`REFRESH`, the ISO week, one of its build arguments). The agent image before is kept as `agentlab/agent:previous`
  when a new one replaces it; when the
  build fails, or agents don't come up healthy on the new image, the build pins that changed are held, the previous
  image is put back and those agents are deployed on it again.
- **agentlab's own dependencies** (the workspace's npm packages, Bun, and the `versions.json` pins above) are kept
  current on every machine that runs agentlab by the host's daily `deps-upgrade` job (`apps/backend/src/features/deps/`): each
  machine upgrades, tests on itself (capped), and deploys through `update`. It needs no GitHub sign-in, push access
  or host agent. The repo itself is kept current by Dependabot (`.github/dependabot.yml`), whose pull requests CI
  checks like any other. The job keeps these promises:
  - **One base, the deployed release's.** Every run starts from the release the machine runs (agentctl's `current`
    link), read as its commit has it (the dependency files the release build replaced are put back from its
    `.deps-base`), plus this install's pins and the accepted overlay (applied by the release's own
    `apps/agentctl/launcher/overlay.ts`, as a release would build it). A run stays on the release it started from.
  - **Tested here, never a whole suite at once.** The candidates are applied to a scratch copy of the base and
    checked: when packages or Bun moved, `bun install` (a capped scope: 3 GB, no swap, 30 min) and `bun run
typecheck` (a sandboxed unit without network, the same cap, 15 min; a failure lists the code it points at,
    `path:line message`); then the tests the change can affect, one app or package per sandboxed unit (the same cap,
    15 min each; a full `bun test` once grew to 28 GB and took the homelab down). Tests that run on a real Valkey get
    one of their own inside their unit (the host's `valkey-server`, on a socket in the unit's private `/tmp`).
  - **The sandbox is root, as CI is, in a `/` of its own.** The tests chown to the agent's uid and write root-only
    files, which a unit user of its own can't (they failed on this machine without any upgrade). Upgraded third-party
    code runs there, and its output reaches the hub card and logs, so what root could read is what the sandbox has: a
    `RootDirectory` that is an empty folder with only the system (`/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`,
    read-only), the few files of `/etc` programs need (users, name lookups, certificates, the linker, git's and the time
    zone's), the scratch copy, Bun and Valkey bound into it. The data folder, secrets, the agents, `/opt`, `/mnt` (the
    Windows drives), `/var` and `/run` (the Docker and systemd sockets) are not there. The rest of `/etc` is left out
    rather than made inaccessible: systemd's `InaccessiblePaths` does not hold against root's `CAP_DAC_OVERRIDE`.
    Capabilities are cut to `CAP_CHOWN`, `CAP_FOWNER`, `CAP_DAC_OVERRIDE`, `CAP_SETUID` and `CAP_SETGID`, the ones the
    failing folders fail without (each checked by dropping it; the last two are for the tests that run a program as
    another user), with no new privileges, a `@system-service` system call filter, no namespaces, no
    network but the unit's own loopback and Unix sockets, hidden processes and kernel settings. The trade-off: root
    reads all of `/usr` and the listed `/etc` files, so nothing secret may be left in them; `RestrictSUIDSGID` stays
    off because the file tests make setgid folders. The sandbox has no network, so the run's Bun package cache (a
    folder of the run's own, filled by its installs, bound writable into each test unit, removed when the run ends) is
    what the tests that install packages from a lock install from.
  - **Only what the change can affect.** The copy's own `scripts/ci/affected.ts --deps-dirs <base> <copy>` reads its
    dependency files against the base's, with the same rules CI applies to a pull request and the files that
    otherwise reach everything read key by key. A new Bun, a lock moved with no manifest, or anything but a version
    moved there runs every app and package; an image pin runs the stacks' render tests (`apps/agentctl`), Valkey's also
    the tests on a real Valkey; a build pin the render tests; a root tool only the linter runs (`oxlint`,
    `oxlint-tsgolint`) only the install (no lint runs here), any other root package every test; a member's package its tests and its dependents'.
    When the selector can't say, every app and package with tests runs, still one at a time.
  - **Attribution, not guessing.** A red test is not yet the upgrade's: its folder runs again on the candidate and on
    the base alone (installed once a run from its own lock). Only a test red on the candidate again while green on the
    base holds the upgrade back. Red on the base too fails on this machine without the upgrade (a missing tool, say);
    green on the rerun is a flake. Either way the upgrade is taken (when nothing else failed) and the test is recorded
    as a flake: shown once, on the run's card, as a bug to fix. A test already red on the base this run is the base's
    at once, without reruns. A test found red on the base later in the run frees what was held for it alone, to be
    tried again.
  - **A build pin's program runs here first.** A new `codebase-memory-mcp`, `pctx` or `ttyd` is downloaded, its
    checksum checked, and asked its `--version` in the same sandbox before anything else: an upstream build can start
    asking for processor instructions this machine lacks without saying so. One that does not run is held (`run`) and
    only a newer release is tried; one that can't be downloaded is left for the next run.
  - **A real failure explains itself.** A held upgrade (`held.json`) keeps its check (`install`, `typecheck`,
    `download`, `run`, `test`) and, for tests, which failed twice with it and passed without it and their failed cases,
    with what they expected and got; the
    hub says the first one in a sentence and Jobs has the whole log, as the task for whoever fixes the code. Nothing
    fixes code by itself. A set of many that is held is bisected: each upgrade alone on top of what passed, at most 4 a
    run (the rest wait for the next run).
  - **Retried once per change.** A hold is tried again only when the deployed release has moved on (a fix may be in
    it) or a newer version is out, never silently every day.
  - **A hold ends when its version arrives.** A hold counts only while the tree it is judged against has not reached
    its version (`@agentlab/platform/releases/held`, `liveHolds`): the job judges against its base, the hub's card and
    `agentctl status` against the running release. When a release takes the version another way, or a newer one
    replaces it, the hold is gone from the card on the next deploy and from `held.json` on the next run.
  - **Durable and bounded.** The run is an XState machine (`machine.ts`) saved in `<data>/state/deps/run.json` after
    every move: `finding → checking → accepting → done`, with `bisecting` (where to next) and `failed` (the release
    could not be read). A restart mid-run carries on where it was. One process moves the run at a time (`run.lock`): a
    job started meanwhile (the schedule, `update` after a deploy, the hub's "run now") joins the run in flight and
    ends at once. The whole run is bounded at 8 h, past which what passed is taken and the rest deferred.
  - **Never losing what was taken.** What passes becomes the accepted overlay (`<data>/state/deps/overlay`, the one
    before kept as `overlay.prev`), whose `overlay.json` lists everything the passing files differ from the commit's
    own by (kept in the base's `.deps-base`), so upgrades accepted before stay; its `baseLock` is the commit's
    `bun.lock`. The next `update` applies it to the release it builds for HEAD (`launcher/overlay.ts`) and deploys it, rolling
    back what breaks a service. Made against another `bun.lock` (the pull moved it), the release (`-partial`) still
    takes the image, build and Bun pins (the health-checked rollout holds a failing one) and leaves the packages out,
    naming them; `update` then asks the watcher to run `deps-upgrade`, which makes them again on the new release (or
    joins the run in flight). `update --dry-run` says the same.
  - **A pull brings code, never versions.** The `versions.json` pins and Bun are each install's own state
    (`<data>/state/deps/pins.json`, seeded from the release it ran before, rewritten with each release the launcher
    builds): a release takes the commit's list of pins (one it adds starts at the commit's version, one it drops
    goes), each at the install's version, the accepted overlay over them, and Bun never below the commit's. So pulling
    main changes no image or tool version; only `deps-upgrade` does, and its base is the release with these pins, so its
    7-day rule holds for every version an install runs. Packages follow the commit's `bun.lock`, which its code needs.
    The launcher prints a `deps:` line only for what changes against the release the install ran before.
    Packages the overlay leaves out (main's `bun.lock` moved on) are said once for the same overlay and lock
    (`<data>/state/deps/stale.json`), and the update asks the deps job to make them again once for that state: the job
    is stopped by the next deploy, so asking at every deploy would never let it finish.
  - **One calm card.** Each run ends with one event (taken N, held M, flaky K) and `status.json`; the hub's Overview
    shows one card for the dependency job's holds and the last run's flakes ("Dependencies: 1 update held back, 1 flaky
    check to fix"), which the next run's replaces; a lone hold keeps its own "Update held back" card. `agentctl
status` and `doctor` say the last run was tested on this machine. A machine with no push access is no failure:
    nothing here needs one.
- Holds show in `agentctl status` / `doctor` (`dependencies`) and on the hub (Overview: one "Dependencies" card, see above).
- **The cluster**: `agentctl update` (by hand, or the watcher's `update` schedule) fast-forwards the repo (never
  merges or discards local changes; with `updates.git_auth = "host-agent"` a private GitHub `origin` is fetched with
  the host agent's own GitHub sign-in, read from its root-only home and passed to that one `git fetch` through its
  environment, never an agent's: the host agent must be on and signed in with read access to the fork, else the update
  fails and `doctor` says so; with `updates.signers_file` naming an allowed-signers file, a commit the checkout would
  move to must carry an SSH signature (read from the raw commit; a GPG one, GitHub's web-flow merge signature
  included, is refused, since the file does not limit who may sign with GPG) and pass `git verify-commit` against that
  file, else the update refuses it before anything changes; GitHub's squash and merge buttons sign with its GPG key, so
  a fork using this merges locally with an SSH-signed commit, or fast-forwards to SSH-signed commits), builds the
  release for the new commit (`cli/agentctl`: `git archive`, the accepted dependency upgrades, `bun install --frozen-lockfile --production`, the companion template), rebuilds or
  pulls the images, and runs `apply`. `apply` redeploys a stack when its file
  changed or when a running container's image is older than its local tag; an agent is only redeployed while idle
  (`--force` overrides). `update` then waits for busy agents, checking every 5 min for up to `updates.wait_hours`,
  updating each the moment it is idle; the core and companions never wait.
- **Whether an agent is busy** comes from the agent itself: the host asks its Accounts app (`runtime.busy`,
  `runtime.inflight`, `runtime.worktrees`, `runtime.sessions`; agentctl through `curl` over `docker exec -u agent` with the agent's
  Accounts key) and never opens T3's database. A stopped agent counts as idle; one that can't answer counts as busy,
  and the janitor leaves its worktrees alone that night.
- **Each deploy finishes before the next step.** A stack is deployed at most once per run, and agentctl waits until
  every service of it runs in a container from this render (each service carries an `agentlab.rendered` label with the
  render's digest) before moving on. Coolify deploys in the background, so without this a second deploy could race
  the first. When a stack doesn't come up, the run fails with the containers' states and Coolify's view of the service;
  containers an interrupted run left behind (`<hash>_<name>`) are named so they can be removed.

When an agent is still busy at the end of the wait, `updates.on_busy` decides, for both layers (agents get it as
`AGENTLAB_ON_BUSY` and `AGENTLAB_UPDATE_WAIT_HOURS`): `defer` leaves it for the next run; `resume` notes the runs in
progress, restarts it, and once T3 answers again sends each chat whose run became `interrupted` the message "The
server restarted for an update; continue where you left off." (`t3 thread send`, as the companion bridge does).

T3 holds a chat's queued messages after a stop, a restart or a failed run, and a new message can land in that queue,
where it would never start. So agentlab starts its own message right after sending it (`queued-run.start`), only while
no run is going and no message the owner typed is waiting, since T3 releases the whole queue with it. A held run is no
work under way (busy checks, waits, turn readings), though its chat and worktree are still kept. Stopping a chat, or
giving up on a step, cancels the messages still held that the owner did not type.
The last run (time, commits, result, agents updated / deferred / chats resumed) is in `<data>/state/update.json`,
shown by `agentctl status` and `doctor` (a failed nightly run is a warning).
