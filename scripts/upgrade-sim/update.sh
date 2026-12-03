#!/bin/bash
# update.sh <name>: `agentctl update --resume` as the owner runs it, as root from a shell, or (VIA=host-agent) from a
# process inside agentlab-host-agent.service, as the host agent's T3 terminal is. Its log is $OUT/update-<name>.log.
set -euo pipefail
# shellcheck source=lib.sh
source "$SIM/lib.sh"
name=$1
log=$OUT/update-$name.log
target=$(cat "$STATE/target")
date +%s >"$STATE/update-$name.start"
rc=0
if [ "$VIA" = host-agent ]; then
  cgroup=/sys/fs/cgroup$(systemctl show -P ControlGroup agentlab-host-agent.service)
  [ -n "$(systemctl show -P ControlGroup agentlab-host-agent.service)" ] || {
    failed "update $name from the host agent's unit" "agentlab-host-agent.service is not running"
    exit 1
  }
  # shellcheck disable=SC2016
  timeout 7200 bash -c 'echo $$ >"$1/cgroup.procs" && exec agentctl update --resume' _ "$cgroup" >"$log" 2>&1 || rc=$?
else
  timeout 7200 agentctl update --resume >"$log" 2>&1 || rc=$?
fi
date +%s >"$STATE/update-$name.end"
echo "$rc" >"$STATE/update-$name.rc"
if [ "$rc" = 0 ]; then
  pass "update $name finished in one run" "$(($(cat "$STATE/update-$name.end") - $(cat "$STATE/update-$name.start"))) s"
else
  failed "update $name finished in one run" "exit $rc: $(grep -v '^\s*$' "$log" | tail -8)"
fi
head=$(git -C "$CHECKOUT" rev-parse HEAD)
if [ "$head" = "$target" ]; then pass "update $name: checkout at the target"; else failed "update $name: checkout at the target" "$head"; fi
record=$DATA/state/update.json
if [ "$(jq -r .result "$record" 2>/dev/null)" = ok ]; then
  pass "update $name: state/update.json says ok"
else
  failed "update $name: state/update.json says ok" "$(cat "$record" 2>/dev/null)"
fi
grep -qiE 'traceback|unhandled|panic' "$log" && failed "update $name: no tracebacks in its output" "$(grep -iE -m3 'traceback|unhandled|panic' "$log")"
exit 3  # the checks run either way
