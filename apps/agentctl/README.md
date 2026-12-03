# agentctl (TypeScript, being ported)

The TypeScript port of `cli/` (Python: `cli/agentlab/*.py`, `cli/agentctl`, tests in `cli/tests/`). Until the cutover
`cli/` is what runs; this folder becomes `agentctl` when it lands, started by the launcher `cli/agentctl` (a sh script)
on the host's own Bun from a release folder.

Renders and deploys the new targets too: every stack's Valkey (persistent, AOF, on no network but its own socket),
the `agentlab-docket` stack (the Docket service and its queue) with each agent's Docket link key, and backs up each
queue and Docket's database.

Uses: `@agentlab/cluster` (it owns `src/toml.ts` and `secrets-map` there), `@agentlab/queue` (renders every stack's
queue; reads the host queue for `status`), `@agentlab/contracts`, `@agentlab/files`, `@agentlab/log`.

Keeps: every command, flag, `--json` shape and exit code; sudo re-exec (`sudo -n` without a terminal or with
`--json`, refused → exit 2, `result.needs = "sudo"`).

Adds to `status` and `doctor`: a "Dependencies" line (the host's dependency upgrades: last run, packages held back;
doctor warns after 14 days), the host queue's failed jobs, and the Python Docket's leftovers in agents' homes ("old
Docket files, safe to delete").

Data: none to migrate. `cluster.toml` and `<data>/state/*` keep their format; the timers (update, backup, janitor)
became host queue schedules, owned by `apps/host`.

## The launcher

`launcher.sh` becomes `cli/agentctl` at cutover (the path `/usr/local/bin/agentctl` links to). It installs the Bun
`.bun-version` asks for under `/opt/agentlab/bun` (the checksum list's signature checked with
`cli/bun-release-key.asc`, which must be in the repo before the first install), builds
`/opt/agentlab/releases/<commit>-<overlay>` from `git archive HEAD` plus the dependency upgrades' accepted overlay
(when it was made against HEAD's lock), keeps the current release and the two used before it (never pruning through
the `current` link), and runs `apps/agentctl/src/main.ts` from `current`. Building needs root, through sudo like any
host-changing command. Run with `python3` (the last Python update re-runs it that way, and the update and backup units
rendered by the Python agentctl do until they are rendered again), it hands over to `sh`, so they carry on into the
TypeScript agentctl. `AGENTLAB_DEV=1` runs the checkout's code on the Bun on `PATH`.

## Ported tests

`bun test apps/agentctl` (the launcher's release test runs as root in a git checkout).

| Python                                                                                       | TypeScript                                 | Not carried over, and why                                                                       |
| -------------------------------------------------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `test_cli.py` Config, Migration (config)                                                     | `config.test.ts`                           |                                                                                                 |
| `test_cli.py` Rendering, Migration (render), Yaml, TomlEdits                                 | `render.test.ts`                           | the TS stacks' queues and Docket are new cases                                                  |
| `test_cli.py` Migration (operations), DoctorHost                                             | `ops.test.ts`                              |                                                                                                 |
| `test_cli.py` Cloudflare (+ FakeCloudflare)                                                  | `cloudflare.test.ts`, `fake-cloudflare.ts` |                                                                                                 |
| `test_cli.py` Privileges                                                                     | `privileges.test.ts`                       | the "config not readable" cases: the tests run as root, who reads everything                    |
| `test_cli.py` Init, ConfigEdit, RemoveNetwork, HostsFile                                     | `misc.test.ts`                             |                                                                                                 |
| `test_cli.py` AgentCompanions, AgentNative, Revive, StatusOfCompanions                       | `companions.test.ts`                       |                                                                                                 |
| `test_cli.py` DiskSizes                                                                      | `disks.test.ts`                            |                                                                                                 |
| `test_cli.py` UnusedDisks                                                                    | `diskimages.test.ts`                       |                                                                                                 |
| `test_cli.py` PrivateNetwork, RequireWarp, EnrollmentExposure, HostTunnelCheck, PrivateHttps | `network.test.ts`                          |                                                                                                 |
| `test_cli.py` WslAutostart, SafeSwitch                                                       | `switch.test.ts`                           |                                                                                                 |
| `test_health.py`                                                                             | `health.test.ts`                           |                                                                                                 |
| `test_hostagent.py`                                                                          | `hostagent.test.ts`                        |                                                                                                 |
| `test_preflight.py`                                                                          | `preflight.test.ts`                        |                                                                                                 |
| `test_template.py`                                                                           | `template.test.ts`                         |                                                                                                 |
| `test_updates.py`                                                                            | `updates.test.ts`                          | HostServices also restart on a release switch (the release's files all carry the commit's time) |
| `test_setup.py`                                                                              | `setup.test.ts`                            | the "never readable while written" chmod trace: writes are atomic at 0600 from the start        |
| (new)                                                                                        | `status.test.ts`, `launcher.test.ts`       |                                                                                                 |

`apps/parity/cases/agentctl.test.ts` runs both builds on the same cluster.toml: `config`, the listings, every config
mistake and argument error (message and exit), and the rendered files, the differences meant listed in
`apps/parity/expected-diffs/agentctl.ts`.
