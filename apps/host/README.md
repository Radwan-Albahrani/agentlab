# host (TypeScript)

The TypeScript port of `host/` (Python: `host/watch`, `host/throttle`, `host/janitor`, `host/bin/agentlab-mount-storage`,
`host/safe.py`, `host/cluster.py`, `host/fsm.py`, tests in `host/tests/`). `host/install/*.sh` and `host/systemd/` stay
shell and unit templates. Runs as root under systemd, on Bun.

One program, several units (`bun apps/host/src/main.ts <command>`):

| Command                   | What                                                                                                                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `watch`                   | the sensing loops (storage, secrets, containers every 30 s; agents' request folders every second), the host queue's workers, the schedules, and the host API for the hub on `<data>/hub/host.sock`                 |
| `throttle`                | the heavy-job admission broker (a live service, not queued: it answers a waiting shim in milliseconds)                                                                                                             |
| `mount-storage`           | boot-time mounts of the storage images (`agentlab-disks.service`)                                                                                                                                                  |
| `scan`                    | the per-folder storage breakdown, run by the watcher in a unit of its own                                                                                                                                          |
| `janitor --dry`           | what a cleanup would remove, for a person at the terminal                                                                                                                                                          |
| `janitor`, `deps-upgrade` | a chore's work, in a process its job starts (`nice -n 10 ionice -c 3`, as the Python timers' units ran it): its walks and copies are synchronous and would stall the watcher; it ends with a `result: <json>` line |

Uses: `@agentlab/cluster`, `@agentlab/requests` (it owns the throttle spool format there, `spool.ts`), `@agentlab/files`
(it owns `safe.ts` there: `O_NOFOLLOW` per component through `/proc/self/fd`), `@agentlab/queue`, `@agentlab/contracts`
(it owns `host.ts`), `@agentlab/log`.

## The host queue

Valkey at `/run/agentlab/queue.sock` (`AGENTLAB_QUEUE`), four queues for four kinds of concurrency:

| Queue           | Concurrency | Jobs                                                                                                                                                                                       |
| --------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `host`          | 1           | `manage` (the hub's Manage screens), `convert` (a disk to btrfs, progress from agentctl's state file), `update` (`agentctl update --scheduled`), `backup` (`agentctl backup run`)          |
| `host-requests` | 2           | `request` (an agent's companion request: create, remove, connect, disconnect, restart, stop, start)                                                                                        |
| `host-chores`   | 2           | `janitor`, `deps-upgrade`, each in a process of its own                                                                                                                                    |
| `host-network`  | 1           | `join-networks` (core services back on every agent's network, an agent taken off a network Coolify added): never behind a long chore, as the Python watcher fixed it within its 30 s round |

Every job that runs agentctl does so in a transient unit (`systemd-run --unit agentlab-job-<job id>-<try>`), its output
in `<data>/hub/watch/jobs/<job id>.log` and its exit code in a file beside it. The unit gets `AGENTLAB_CONFIG` and
`AGENTLAB_CLUSTER` from the watcher (a transient unit inherits none); `update` and `backup` run at `Nice=10` and idle IO
like the timers' units did, and a backup stops after 3 h (a stuck one would hold agentctl's lock). The job keeps the run in its data while it
lasts, so a job picked up again after its worker died (a watcher restart, an update of the host app, a crash) follows
the same unit instead of starting a second run. agentctl saying no fails the job at once with agentctl's words; a run
that never started or was lost is tried again. A secret never enters a job: the watcher writes it at intake.

Schedules (job schedulers in the cluster's time zone) replace `agentlab-janitor.timer`, `agentlab-backup.timer` and
`agentlab-update.timer`: `janitor` twice a day (and at once when a disk passes 90 %), `backup` at `backups.time`,
`update` at `updates.time` when `updates.agentlab` is `daily`, `deps-upgrade` daily. The hub lists them, runs one now,
and retries or dismisses failed jobs through the jobs API on the same socket.

`deps-upgrade` (`src/deps/`): every pinned npm package, Bun and Valkey's image moved to the newest version published
at least 7 days ago (Drizzle on its rc/beta line), in a scratch copy of the current release; install with network, then
`bun run verify`, `bun test` and hub/web's vitest in a sandboxed unit (no network, a dynamic user, read-only system).
What passes becomes `<data>/state/deps/overlay/` (the one before kept as `overlay.prev`); when the whole set fails, each
upgrade is tried alone on the passing set and the ones that fail are held in `held.json` with the check and its last
lines, tried again once a newer version appears. A new Bun is downloaded from its GitHub release, the checksum list's
signature checked with `cli/bun-release-key.asc` from the release. `status.json` is what `agentctl status` reports.

## Files

| File                                     | What                                                                                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`                            | the commands above; `watch` migrates, starts workers, the API and the loops                                                                   |
| `src/settings.ts`, `src/context.ts`      | paths and intervals; what every part works with (`Host`)                                                                                      |
| `src/run.ts`, `src/store.ts`             | commands as argument lists; the watcher's JSON files and the activity log                                                                     |
| `src/api/server.ts`                      | `contracts/host.ts` and the jobs API on the unix socket (0660, the hub's group)                                                               |
| `src/jobs/`                              | job definitions, adding them, the agentctl units, each job's worker, the schedules                                                            |
| `src/watch/`                             | storage (alerts, usage, conversions, the scan, btrfs stored sizes), secrets, inventory and network fixes, agents' requests, the settings rule |
| `src/janitor/`                           | the cleanup and the package-file dedupe                                                                                                       |
| `src/throttle/`                          | the broker, its scheduler, learned peaks, live facts, the spool                                                                               |
| `src/deps/`                              | the dependency upgrade and where versions come from                                                                                           |
| `src/mount-storage.ts`, `src/migrate.ts` | boot-time mounts; the first start after the Python watcher                                                                                    |

## Upgrading from the Python watcher

`src/migrate.ts` runs once on the first start of `watch` (each step recorded in `<data>/hub/watch/.migrations.json`,
what it takes backed up in `<data>/hub/watch/.pre-ts/<step>/`, 0700; an input removed only once its job is in the
queue):

- `jobs/<id>.json` still `running` → a `manage` job that re-attaches to its unit `agentlab-job-<id>` and reads its log
  (linked as `manage-<id>.log`). It goes first, so nothing queued behind it starts agentctl beside it.
- `jobs/queue/*.json` (the hub's queued Manage jobs) → `manage` jobs, oldest first, job id `manage-<old id>`; a
  `storage.convert` → a `convert` job; one that doesn't fit the contract still becomes a job, which fails with why.
- Finished jobs (`jobs/<id>.json` done or failed) are not carried: their outcome is already on the activity feed
  (`events.jsonl`, kept), and their logs stay in `jobs/`.
- `requests/<action>~<target>` (the hub's buttons pressed just before the update) → carried out as the API would.
- Agents' `~/.agentlab/requests/<action>~companion~<name>` → a secret or settings answered at once, the rest `request`
  jobs; each answered in the old form (`~/.agentlab/results/<old name>.json`), where the old `companion` command waits.
  A secret's value is never in a backup, an answer or a log. An agent still on the Python image keeps writing that form
  until its own update (which waits for it to be idle), so the watcher's intake answers it the same way after the first
  start too (`takeOld` in `src/watch/agent-requests.ts`); it goes with the Python image.

Unchanged and read as they are: `state.json`, `usage.json`, `containers.json`, `events.jsonl`, the throttle's
`peaks.json`, agentctl's `<data>/state/*`. Tested on files in the Python formats (`test/fixtures/python/`).

## Ported tests

| Python (`host/tests/test_host.py`)                                                                               | TypeScript                                | Notes                                                                                          |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `Throttle`                                                                                                       | `test/throttle.test.ts`                   | plus: a Python-written `peaks.json`, the broker's whole round                                  |
| `SafeFolder`                                                                                                     | `packages/files/src/safe.test.ts`         |                                                                                                |
| `Watch` (alerts, janitor at 90 %, breakdown, stored bytes, storage check, conversions, filesystems, disk images) | `test/storage.test.ts`                    | plus: a scan off btrfs                                                                         |
| `Watch` (secret fingerprints, rules, companion secrets, pending, extra secrets)                                  | `test/secrets.test.ts`                    | plus: a redeploy rule becomes a job                                                            |
| `Watch` (`test_hub_requests`)                                                                                    | `test/api.test.ts`                        | the request files are the host API now; plus the socket's mode and a typed client              |
| `Watch` (extra stacks, Coolify projects, check containers, networks, inventory tags)                             | `test/inventory.test.ts`                  | plus: core services rejoined, the hub may restart only ours                                    |
| `AgentRequests`                                                                                                  | `test/agent-requests.test.ts`             | requests are `<id>.json` now; plus the last failure answered                                   |
| `Dedupe`, `BuildCachesAndTranscripts`, `Janitor`, `Trim`, `CleanupEvent`, `ScratchBuilds`, `WorktreeNotice`      | `test/janitor.test.ts`                    | the worktree notice skips without git                                                          |
| `Jobs`                                                                                                           | `test/jobs.test.ts`, `test/queue.test.ts` | the queue file still being written: `test/migrate.test.ts` (only the migration reads them now) |
| `JobMachine`, `MachineTable`                                                                                     | none                                      | `host/fsm.py`'s job machine is gone: BullMQ's job states replace it (plan section 11)          |
| `PickPackage`, `HostTunnel`, `SysboxInstall`, `ExampleCluster`                                                   | `test/install.test.ts`                    | plus `agentlab-mount-storage`, which had no test                                               |
| (new)                                                                                                            | `test/migrate.test.ts`                    | the first start on Python-format files, run twice                                              |
| (new)                                                                                                            | `test/deps.test.ts`                       | the grace per source, the overlay, the bisect and holds                                        |

`test/queue.test.ts` needs a Valkey (`AGENTLAB_TEST_QUEUE`, as `scripts/check.sh ts` sets); `test/install.test.ts` needs
the repo's `host/install` and `cluster.example.json`, which the ts check's copy of the workspace leaves out today.

```
bun test apps/host
```
