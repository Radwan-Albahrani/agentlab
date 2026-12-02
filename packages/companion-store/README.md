# @agentlab/companion-store (being ported)

The contract between a companion and the hub, from `companion/tables.py` (and its hub copy), `settings_rule.py` (three
copies) and `policy.py` (two): Drizzle schemas of `companion.db` (the companion writes, the hub reads) and `config.db`
(the hub writes, the companion reads), the heartbeat, status and settings-schema shapes, the settings rule (also used by
the host for an agent's settings request) and the notice policy (pure, so the hub's dry run decides as the bot does).
