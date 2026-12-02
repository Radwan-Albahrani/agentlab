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
