# @agentlab/companion-store

The contract between a companion and the hub, owned by `apps/companion`:

- `tables.ts`: Drizzle schemas of `companion.db` (the companion writes, the hub reads: events, tasks, thread, items,
  decisions, channels, polls, pulls, store, meta) and `config.db` (the hub writes, the companion reads:
  channel_settings, notice_prefs, routing_rules, instructions, channel_features), and the shapes of their rows and of
  `heartbeat.json`, `settings-schema.json`, `whatsapp-link.json` and the launcher's `status.json`.
- `migrations.ts`: both databases' SQL as Drizzle migrations; `0000_baseline` is the tables the Python companion and
  hub made, so an existing database is taken as it is (a `VACUUM INTO` backup in `.pre-ts/<step>/` first) and a
  column an older companion lacked is added with its default.
- `settings-rule.ts`: what each `settings.json` value may hold, and the file's one format (`dumps`: the same bytes
  whoever writes it). The host uses it for an agent's settings request.
- The words its rows hold (phases, item and decision kinds and states, connection states) are
  `@agentlab/core/companion-model`'s; the notice policy (where a notice to the owner goes and which routing rules
  apply, the same code the hub's dry run runs) is `@agentlab/core/policy`.
- `store.ts`: `CompanionStore`, the companion's side: writes `companion.db` (unchanged rows skipped), the heartbeat
  and the WhatsApp link file (0600), reads settings (live) and `config.db` (read-only, every 2 s at most).

Tests: `bun test packages/companion-store` (`test/fixtures/settings_table.json` is the table the bot, the hub and the
host each run).
