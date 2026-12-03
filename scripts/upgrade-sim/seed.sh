#!/bin/bash
# seed.sh: people's data on the Python cluster, each area by its own seeder (seed-*.sh).
set -euo pipefail
# shellcheck source=lib.sh
source "$SIM/lib.sh"
for s in "$SIM"/seed-*.sh; do
  log=$OUT/$(basename "$s" .sh).log
  if bash "$s" >"$log" 2>&1; then pass "$(basename "$s")"; else fail_log "$(basename "$s")" "$log"; fi
done
