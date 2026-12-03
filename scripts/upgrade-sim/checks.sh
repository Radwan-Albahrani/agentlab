#!/bin/bash
# checks.sh <name>: what must hold after update <name>: healthy containers with clean logs, the hub answering, the
# host's units, nothing people rely on lost or re-moded (snapshot diff), the migrations' backups and records, each
# area's own checks (verify-*.sh), and after the second update, that it changed nothing.
set -uo pipefail
# shellcheck source=lib.sh
source "$SIM/lib.sh"
name=$1
since=$(cat "${STATE:?}/update-$name.start")

# Slack's and Telegram's addresses are fixed, so with fake tokens a companion stops where Slack refuses them, after its
# migration and the transports' setup (the Python companion did the same): that is its expected end here.
EXPECTED_DOWN=""
sleep 30
# The work the update carried over (the watcher's queued admin jobs) runs first: it may change the cluster again. (Its
# delayed jobs are the schedules: janitor, backups, updates.)
host_queue() { /opt/agentlab/valkey/valkey-cli -s /run/agentlab/queue.sock --raw "$@"; }
for _ in $(seq 120); do
  busy=$(($(host_queue LLEN agentlab:host:wait) + $(host_queue LLEN agentlab:host:active) +
    $(host_queue ZCARD agentlab:host:prioritized)))
  [ "$busy" = 0 ] && break
  sleep 5
done
if [ "$busy" = 0 ]; then pass "the host queue's jobs ran"; else failed "the host queue's jobs ran" "$busy still waiting"; fi
for c in $(docker ps -a --format '{{.Names}}' | grep -E '^agentlab-companion-.*-companion-1$'); do
  if docker logs --since "$since" "$c" 2>&1 | grep -q 'error: "invalid_auth"'; then
    EXPECTED_DOWN="$EXPECTED_DOWN $c"
    pass "$c started its transports and reached Slack, which refused the fake token"
  fi
done
export EXPECTED_DOWN

if wait_healthy 600; then pass "every container running and healthy"; else failed "every container running and healthy" "$(unhealthy)"; fi
docker ps -a --format '{{.Names}}\t{{.Image}}\t{{.Status}}' >"$OUT/containers-$name.txt"

# The services' logs since the update began: no tracebacks, uncaught errors or error-level lines.
for c in $(docker ps -a --format '{{.Names}}'); do
  docker logs --since "$since" "$c" >"$OUT/logs-$name-$c.txt" 2>&1 || true
  bad=$(grep -aiE 'traceback|uncaught|unhandled|"level":(50|60)|"level":"(error|fatal)"|\bERROR\b|\bFATAL\b' \
    "$OUT/logs-$name-$c.txt" | grep -avf "$SIM/logs.allow" | head -5)
  if [ -n "$bad" ]; then failed "no errors in $c's log" "$bad"; else pass "no errors in $c's log"; fi
done

code=$(curl -s -o "$OUT/overview-$name.json" -w '%{http_code}' --max-time 20 http://127.0.0.1:7190/api/overview)
if [ "$code" = 200 ] && jq -e . "$OUT/overview-$name.json" >/dev/null; then pass "/api/overview answers"; else
  failed "/api/overview answers" "HTTP $code $(head -c 200 "$OUT/overview-$name.json")"
fi

# The host: the Python version's timers gone, the TypeScript host's units running.
for u in agentlab-janitor.timer agentlab-backup.timer agentlab-update.timer agentlab-janitor.service \
  agentlab-backup.service agentlab-update.service; do
  if [ -e "/etc/systemd/system/$u" ]; then failed "old unit $u removed" "$(systemctl is-active "$u")"; else pass "old unit $u removed"; fi
done
for u in agentlab-queue.service agentlab-watch.service agentlab-disks.service agentlab-throttle.service \
  agentlab-firewall.service agentlab-host-agent.service; do
  state=$(systemctl is-active "$u")
  if [ "$state" = active ]; then pass "unit $u active"; else failed "unit $u active" "$state; $(journalctl -u "$u" -n 5 --no-pager -q)"; fi
done
grep -qs 'python' /etc/systemd/system/agentlab-*.service &&
  failed "no unit runs Python" "$(grep -ls python /etc/systemd/system/agentlab-*.service)"
for u in agentlab-watch.service agentlab-queue.service agentlab-host-agent.service; do
  bad=$(journalctl -u "$u" --since "@$since" --no-pager -q | grep -aiE 'traceback|uncaught|unhandled|\berror\b' |
    grep -avf "$SIM/logs.allow" | head -5)
  if [ -n "$bad" ]; then failed "no errors in $u's journal" "$bad"; else pass "no errors in $u's journal"; fi
done

# Nothing lost: every path from before the update is still there with its mode and owner (snapshot.changes lists
# what the migrations remove or rewrite on purpose), and secrets and keys keep their bytes (snapshot.identical).
bash "$SIM/snapshot.sh" "after-$name"
before=$STATE/before.tsv
[ "$name" = second ] && before=$STATE/after-first.tsv
expected() { grep -v '^#' "$SIM/snapshot.changes" | grep -v '^$' | sed 's/[.[\^$]/\\&/g; s/\*/.*/g; s/^/^/; s/$/\t/'; }
identical() { grep -v '^#' "$SIM/snapshot.identical" | grep -v '^$' | sed 's/[.[\^$]/\\&/g; s/\*/.*/g; s/^/^/; s/$/\t/'; }
lost=$(join -t $'\t' -v1 <(cut -f1 "$before") <(cut -f1 "$STATE/after-$name.tsv") | sed 's/$/\t/' |
  grep -vf <(expected) | sed 's/\t$//')
if [ -n "$lost" ]; then failed "no file lost" "$(echo "$lost" | head -20)"; else pass "no file lost ($(wc -l <"$before") paths)"; fi
remoded=$(join -t $'\t' <(cut -f1-4 "$before") <(cut -f1-4 "$STATE/after-$name.tsv") |
  awk -F'\t' '$2 != $5 || $3 != $6 || $4 != $7 { print $1 "\t" $3 " " $4 " -> " $6 " " $7 }' | grep -vf <(expected))
if [ -n "$remoded" ]; then failed "modes and owners kept" "$(echo "$remoded" | head -20)"; else pass "modes and owners kept"; fi
changed=$(join -t $'\t' <(cut -f1,5 "$before") <(cut -f1,5 "$STATE/after-$name.tsv") |
  awk -F'\t' '$2 != $3 { print $1 "\t" }' | grep -f <(identical) | sed 's/\t$//')
if [ -n "$changed" ]; then failed "secrets and keys byte-identical" "$(echo "$changed" | head -20)"; else
  pass "secrets and keys byte-identical ($(cut -f1 "$before" | sed 's/$/\t/' | grep -cf <(identical)) files)"
fi
echo "$lost" >"$OUT/lost-$name.txt"
while IFS=$'\t' read -r repo head; do
  g() { git -c safe.directory='*' -C "$repo" "$@"; }
  if g merge-base --is-ancestor "$head" HEAD; then
    pass "companion checkout $(basename "$repo"): its history kept ($(g log --oneline -1 | cut -c1-60))"
  else
    failed "companion checkout $(basename "$repo"): its history kept" "$head not in $(g log --oneline -3 | tr '\n' ' ')"
  fi
done <"$STATE/companion-heads.tsv"

# The migrations: each one's record, and the backups of what they rewrote.
for f in "$DATA/hub/data/.migrations.json" "$DATA/hub/watch/.migrations.json"; do
  if [ -s "$f" ]; then pass "migration record $f"; else failed "migration record $f" "missing"; fi
done
for d in "$DATA/hub/watch/.pre-ts" "$DATA/companions/leafy/.pre-ts"; do
  if [ -d "$d" ]; then pass "backups in $d"; else failed "backups in $d" "missing"; fi
done

for v in "$SIM"/verify-*.sh; do
  [ -f "$v" ] || continue
  while IFS= read -r line; do
    case $line in
      PASS\ *) pass "${line#PASS }" ;;
      FAIL\ *) failed "$(printf '%s' "${line#FAIL }" | cut -d: -f1)" "$(printf '%s' "${line#FAIL }" | cut -d: -f2-)" ;;
    esac
  done < <(bash "$v" 2>>"$OUT/verify-$name.err")
done

if [ "$name" = second ]; then
  # A second update changes nothing: no container restarted, no migration ran again, no unit rewritten.
  # shellcheck disable=SC2086  # one name per word
  restarted=$(docker ps --format '{{.Names}}' | grep -vxFf <(printf '%s\n' $EXPECTED_DOWN /none/) | while read -r c; do
    started=$(date -d "$(docker inspect -f '{{.State.StartedAt}}' "$c")" +%s)
    [ "$started" -ge "$since" ] && echo "$c"
  done)
  if [ -n "$restarted" ]; then failed "second update restarted nothing" "$restarted"; else pass "second update restarted nothing"; fi
  again=$(grep -E '^\s*changed|migrat' "$OUT/update-second.log" | head -10)
  if [ -n "$again" ]; then failed "second update is a no-op" "$again"; else pass "second update is a no-op"; fi
fi

if [ "$VIA" = host-agent ] && [ "$name" = first ]; then
  # 4e3be71: run from the host agent's unit, the update ends on its own, then the host agent restarts.
  ended=$(cat "$STATE/update-$name.end")
  restart=$(journalctl --since "@$since" --no-pager -q -o cat | grep -m1 'restart the host agent after agentctl' || true)
  entered=$(date -d "$(systemctl show -P ActiveEnterTimestamp agentlab-host-agent.service)" +%s 2>/dev/null || echo 0)
  if [ "$(cat "$STATE/update-$name.rc")" = 0 ]; then pass "update from the host agent's unit was not cut off"; else
    failed "update from the host agent's unit was not cut off" "exit $(cat "$STATE/update-$name.rc")"
  fi
  if [ -n "$restart" ] && [ "$entered" -ge "$((ended - 2))" ]; then pass "host agent restarted after the update exited"; else
    failed "host agent restarted after the update exited" "transient unit: ${restart:-none}; active since $entered, update ended $ended"
  fi
fi
exit 3
