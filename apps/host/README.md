# host

What runs on the server itself, outside containers: the watcher (the hub's hands, the host queue's workers and
schedules), the throttle broker and the boot-time mounts. Runs as root under systemd, on Bun, from the current release
(`/opt/agentlab/releases/current`); the units, install steps and the host's Valkey build are in
[`host/`](../../host/README.md).

One program, several units (`bun apps/host/src/main.ts <command>`):

| Command                   | What                                                                                                                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `watch`                   | the sensing loops (storage, secrets, containers every 30 s; agents' request folders every second), the host queue's workers, the schedules, and the host API for the hub on `<data>/hub/host.sock` |
| `throttle`                | the heavy-job admission broker (a live service, not queued: it answers a waiting shim in milliseconds)                                                                                             |
| `mount-storage`           | boot-time mounts of the storage images (`agentlab-disks.service`)                                                                                                                                  |
| `scan`                    | the per-folder storage breakdown, run by the watcher in a unit of its own                                                                                                                          |
| `janitor --dry`           | what a cleanup would remove, for a person at the terminal (and the hub's preview job); `--why <reason>` names the run in its record                                                                |
| `janitor`, `deps-upgrade` | a chore's work, in a process its job starts (`nice -n 10 ionice -c 3`): its walks and copies are synchronous and would stall the watcher; it ends with a `result: <json>` line                     |

Uses: `@agentlab/cluster`, `@agentlab/requests` (it owns the throttle spool format there, `spool.ts`), `@agentlab/files`
(it owns `safe.ts` there: `O_NOFOLLOW` per component through `/proc/self/fd`), `@agentlab/queue`, `@agentlab/contracts`
(it owns `host.ts`), `@agentlab/log`.

## The host queue

Valkey at `/run/agentlab/queue.sock` (`AGENTLAB_QUEUE`; `agentlab-queue.service`, root only, append-only data in
`<data>/queues/host`), four queues for four kinds of concurrency:

| Queue           | Concurrency | Jobs                                                                                                                                                                              |
| --------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host`          | 1           | `manage` (the hub's Manage screens), `convert` (a disk to btrfs, progress from agentctl's state file), `update` (`agentctl update --scheduled`), `backup` (`agentctl backup run`) |
| `host-requests` | 2           | `request` (an agent's companion request: create, remove, connect, disconnect, restart, stop, start)                                                                               |
| `host-chores`   | 2           | `janitor`, `janitor-preview` (the same, dry), `deps-upgrade`, each in a process of its own                                                                                        |
| `host-network`  | 1           | `join-networks` (core services back on every agent's network, an agent taken off a network Coolify added): never behind a long chore, so it is fixed within a 30 s round          |

Every job that runs agentctl does so in a transient unit (`systemd-run --unit agentlab-job-<job id>-<try>`), its output
in `<data>/hub/watch/jobs/<job id>.log` and its exit code in a file beside it. The unit gets `AGENTLAB_CONFIG` and
`AGENTLAB_CLUSTER` from the watcher (a transient unit inherits none); `update` and `backup` run at `Nice=10` and idle IO,
and a backup stops after 3 h (a stuck one would hold agentctl's lock). The job keeps the run in its data while it
lasts, so a job picked up again after its worker died (a watcher restart, an update of the host app, a crash) follows
the same unit instead of starting a second run. agentctl saying no fails the job at once with agentctl's words; a run
that never started or was lost is tried again. A secret never enters a job: the watcher writes it at intake.

Schedules (job schedulers in the cluster's time zone; `apply` removes the systemd timers they replaced): `janitor`
twice a day (and at once when a disk passes 90 %), `backup` at `backups.time`,
`update` at `updates.time` when `updates.agentlab` is `daily`, `deps-upgrade` daily. The hub lists them, runs one now,
and retries or dismisses failed jobs through the jobs API on the same socket.

`deps-upgrade` (`src/deps/`): every pinned npm package, Bun and the third-party pins in `versions.json` (the stacks'
images by their project's GitHub releases, each new tag checked in its registry; the agent image's Node base, git, ttyd
and pctx) moved to the newest version published at least 7 days ago (Drizzle on its rc/beta line;
`@agentlab/releases`; stable releases only, in the tag's variant), in a scratch copy of the current release. Only a
quick check runs on the host: when packages or Bun moved, the install (with network, a scope in `agentlab.slice` capped
at 3 GB without swap, 30 min) and `bun run typecheck` in a sandboxed unit (no network, a dynamic user, read-only
system, the same cap, 15 min). CI decides the rest: the dependency files are committed, signed, on the release's commit
as a `deps/<date>-<hash>` branch and pushed to the checkout's GitHub origin (`src/deps/ci.ts`; git and gh run with
`[updates] deps_git_home` as their home, so its git config signs and its gh sign-in pushes and reads the runs), and
the CI workflow's run on that commit is the verdict (every suite, the browser click-through and the image builds, so
images and build pins are checked there too; the deploy's rollout and the agent image build still roll back and
hold). The job waits for CI as a delayed job (looking every 2 min, for at most 2 h) and deletes the branch once CI said.
What passes becomes `<data>/state/deps/overlay/` (the one before kept as `overlay.prev`); when the whole set fails, each
upgrade is tried alone on the passing set (one CI run each, at most 4 a run; the rest wait for the next run) and the
ones that fail are held in `held.json` with the check (`install`, `typecheck`, `download` or `ci`), its lines (for CI:
the run's URL, the failed job and its failed tests) and the run's `url`, tried again once a newer version appears or
the checks change (`CHECKS`). The run is an XState machine (`src/deps/machine.ts`: finding → checking → pushing →
awaiting_ci → accepting → done, with bisecting, push_failed, failed and ci_timeout) saved in `run.json` after every
move, so a restart carries on waiting for the same CI run. A new Bun is downloaded from its GitHub release, the checksum list's
signature checked with `cli/bun-release-key.asc` from the release. `status.json` is what `agentctl status` reports;
`held.json` and agentctl's `rolled-back.json` (updates that broke a service once deployed) are what the host API's
`held` call gives the hub.

## Files

| File                                     | What                                                                                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/main.ts`                            | the commands above; `watch` migrates, starts workers, the API and the loops                                                                   |
| `src/settings.ts`, `src/context.ts`      | paths and intervals; what every part works with (`Host`)                                                                                      |
| `src/run.ts`, `src/store.ts`             | commands as argument lists; the watcher's JSON files and the activity log                                                                     |
| `src/api/server.ts`                      | `contracts/host.ts` and the jobs API on the unix socket (0660, the hub's group)                                                               |
| `src/jobs/`                              | job definitions, adding them, the agentctl units, each job's worker, the schedules                                                            |
| `src/watch/`                             | storage (alerts, usage, conversions, the scan, btrfs stored sizes), secrets, inventory and network fixes, agents' requests, the settings rule |
| `src/janitor/`                           | the cleanup (its record in `cleanup.json`), orphaned processes in agents, agentlab's leftovers on the host, the package-file dedupe           |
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

## Tests

On CI, or one file at a time on a host (`TESTS=apps/host/test/deps.test.ts scripts/check.sh tests`, capped).
`test/queue.test.ts` needs a Valkey (`AGENTLAB_TEST_QUEUE`, as `scripts/check.sh tests` sets);
`test/install.test.ts` runs the repo's `host/install` steps; `test/migrate.test.ts` starts on files in the Python
watcher's formats (`test/fixtures/python/`), twice.
