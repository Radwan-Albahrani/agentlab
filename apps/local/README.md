# agentlab-local

Lets an agentlab agent use a person's own computer: one command installs it, asks what to share and how the agent
reaches the computer, runs an MCP server behind a token, checks the public address end to end and prints what to paste
into the hub (or a link that fills the hub's form in). It then keeps running in the background. It runs on the
person's computer, never on the cluster.

```sh
curl -fsSL https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/main/apps/local/install.sh | sh
```

```powershell
irm https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/main/apps/local/install.ps1 | iex
```

The scripts download the binary for the system from the newest `local-v*` release, install it only when its SHA-256
matches the release's `SHA256SUMS`, put it on the PATH and start the setup. The hub's "Connect your computer" sheet
shows the command with one more argument, the agent's page in the hub, which the setup gets as `--hub`, so its end
links back to that agent's form:

```sh
curl -fsSL https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/main/apps/local/install.sh | sh -s hub.example.com/agents/sara
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/Radwan-Albahrani/agentlab/main/apps/local/install.ps1))) hub.example.com/agents/sara
```

## Commands

| Command                       | What it does                                                                              |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `agentlab-local`              | Sets up the first time; afterwards starts it in the background (or says it already runs). |
| `agentlab-local setup`        | Asks everything again.                                                                    |
| `agentlab-local status`       | Whether it runs: process, uptime, address, last check, and the end of its log.            |
| `agentlab-local show`         | The address, token and hub link again.                                                    |
| `agentlab-local stop`         | Ends it and keeps it from starting again at sign-in.                                      |
| `agentlab-local rotate`       | A new token (the old one stops working at once); restarts it if it runs.                  |
| `agentlab-local uninstall`    | Stops it, removes its background registration, its setup folder and the binary.           |
| `agentlab-local --foreground` | Runs attached to the terminal, for debugging; what the background registration runs, too. |
| `--hub <page>`                | With the first two: the agent's page in the hub, which the link at the end opens.         |

## What it shares

- **Files only** (the default): `@modelcontextprotocol/server-filesystem`, confined to the folders the person names.
- **Files and terminal**: `@wonderwhy-er/desktop-commander`, which runs commands as the person. The setup says so
  before it's picked, and turns its telemetry off.

Both run through the binary's own Bun (`BUN_BE_BUN=1 agentlab-local x --bun <package>@<version>`), pinned, one stdio
process per MCP session. agentlab-local bridges them to streamable HTTP on `/mcp` and checks the token (a bearer
header, compared in constant time) on every request before anything else.

## How the agent reaches it

| Way                  | What runs                                                                             |
| -------------------- | ------------------------------------------------------------------------------------- |
| Tailscale Funnel     | `tailscale funnel <port>`; the setup signs in and opens the one-time Funnel approval. |
| ngrok                | `ngrok http <port>` with the person's authtoken, on their free dev domain.            |
| Cloudflare Tunnel    | `cloudflared tunnel run` with the tunnel's token, on the person's own hostname.       |
| Same private network | Nothing: the server listens on the computer's private address (a LAN or VPN).         |

The tunnel runs in the same process as the server and is restarted when it exits. Before it says it's ready, and again
every 10 minutes, it checks the public address: an MCP `initialize` with the token must answer, and one without it must
get 401.

## Running in the background

Starting always hands it to the system, so closing the terminal that started it doesn't stop it, and it comes back
after a restart or sign-in:

- **Linux:** a `systemd --user` unit (`agentlab-local.service`, `Restart=on-failure`) with lingering turned on. Where
  there is no user systemd, a detached process in its own session (`setsid`); that one doesn't come back after a
  restart, and the setup says so.
- **macOS:** a launchd agent (`dev.agentlab.local`, `RunAtLoad`, `KeepAlive` on failure).
- **Windows:** a scheduled task (`agentlab-local`) for the person, started at once and at every sign-in. It runs
  `conhost.exe --headless agentlab-local.exe --foreground`, so there is no window or console, and its parent is the
  Task Scheduler, not the PowerShell that started it. It has no time limit and restarts on failure. Where a task can't
  be registered, it is a detached process with its window hidden (no restart after a reboot).

## Where it keeps things

One folder, readable only by the person (0700; the files in it 0600): `$XDG_CONFIG_HOME/agentlab-local` on Linux,
`~/Library/Application Support/agentlab-local` on macOS, `%APPDATA%\agentlab-local` on Windows (`AGENTLAB_LOCAL_HOME`
changes it).

- `config.json`: the setup and the token.
- `running.json`: the running instance (pid, start, address, last check), for `status`.
- `agentlab-local.log`: its log, trimmed to the last 2000 lines.

## Building and releasing

`bun src/build.ts [out] [target...]` builds the binaries (`bun build --compile`: macOS arm64 and x64, Linux x64 and
arm64, Windows x64) and their `SHA256SUMS`. A `local-v<version>` tag matching `package.json`'s version runs
`.github/workflows/local-release.yml`: it builds, runs each binary on its own system, and publishes the release with
the install scripts.

Tests are in `tests/local/<feature>/{unit,integration}`.
