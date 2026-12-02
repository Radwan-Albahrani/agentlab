# host (TypeScript, being ported)

The TypeScript port of `host/` (Python: `host/watch`, `host/throttle`, `host/janitor`, `host/bin/agentlab-mount-storage`,
`host/safe.py`, `host/cluster.py`, `host/fsm.py`, tests in `host/tests/`), plus the backups `cli/agentlab/backup.py` runs
(they become a host job). `host/install/*.sh` and `host/systemd/` stay shell and unit templates.

One program, several units: `watch` (senses, turns agents' request files into jobs, serves the host API socket for the
hub), `throttle` (admission broker), `mount-storage`. The host queue (`agentlab-queue.service`) runs the jobs: manage,
request, convert, update, deps-upgrade, janitor, backup, join-networks.

Uses: `@agentlab/cluster`, `@agentlab/requests` (it owns the throttle spool format there), `@agentlab/files` (it owns
`safe.ts` there), `@agentlab/queue`, `@agentlab/contracts` (it owns `host.ts`), `@agentlab/log`.
