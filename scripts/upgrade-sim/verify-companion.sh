#!/bin/bash
# verify-companion.sh: after the update to TypeScript, everything seed-companion.sh left for Leafy is still there, or
# became what the companion's first-start migration (apps/companion/src/migrate.ts) makes of it: the queued turn, the
# queued review, the unsent outbox items and the hub asks are jobs on the companion's own queue (BullMQ on its Valkey,
# keys agentlab:<queue>:<job id>). One line per check, PASS <name> or FAIL <name>: <detail> (names hold no colon);
# safe to run again.
set -uo pipefail
NAME=leafy
PROJECT=agentlab-companion-$NAME
HOME_DIR=$DATA/companions/$NAME
DB=$HOME_DIR/companion.db
REC=$STATE/companion
TECH=C0SIMTECH01 DM=D0SIMOWNER1
KA=$TECH:1796200000.000100 KB=$TECH:1796200100.000200 KC=$TECH:1796200200.000500 KD=$DM:1796200400.000800

pass() { printf 'PASS companion %s\n' "$1"; }
fail() { printf 'FAIL companion %s: %s\n' "$1" "$(printf '%s' "$2" | tr '\n' ' ' | cut -c1-300)"; }
q() { sqlite3 -batch -noheader "$DB" "$1" 2>&1; }
row() { q "select value from store where key = '$1'"; }  # row <store key>: its JSON, or nothing
task() { row "task:$1"; }
container() {
  docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$1" |
    head -1
}
VK=$(container queue)
vk() { docker exec "$VK" valkey-cli -s /queue/valkey.sock "$@" 2>&1; }
job() { [ "$(vk EXISTS "agentlab:$1:$2")" = 1 ]; }  # job <queue> <id>: the job is on the queue, in any state

if [ -n "$VK" ] && [ "$(vk PING)" = PONG ]; then pass "Valkey answers"; else
  fail "Valkey answers" "no running container of $PROJECT's queue service (${VK:-none})"
fi
[ -f "$DB" ] || { fail "companion.db exists" "$DB missing"; exit 0; }

# The migration's steps: each recorded once, with how many items it carried over, after a backup of companion.db.
declare -A carried=([ts-review-queue]=1 [ts-turns]=1 [ts-outbox]=1 [ts-hub-asks]=2)
for step in ts-review-queue ts-turns ts-outbox ts-hub-asks; do
  got=$(q "select value from meta where key = '$step'")
  if [ "$got" = "${carried[$step]}" ]; then pass "migration $step recorded"; else
    fail "migration $step recorded" "meta says '${got:-nothing}', expected ${carried[$step]}"
  fi
done
for step in 0000_baseline ts-review-queue ts-turns ts-outbox ts-hub-asks; do
  b=$HOME_DIR/.pre-ts/$step/companion.db
  if [ "$(sqlite3 -batch -noheader "$b" 'pragma quick_check' 2>&1)" = ok ]; then pass "backup .pre-ts/$step"; else
    fail "backup .pre-ts/$step" "$b missing or unreadable"
  fi
done
had=$(sqlite3 -batch -noheader "$HOME_DIR/.pre-ts/ts-review-queue/companion.db" \
  "select count(*) from store where key = 'review_queue'" 2>&1)
if [ "$had" = 1 ]; then pass "backup before ts-review-queue holds the Python queue"; else
  fail "backup before ts-review-queue holds the Python queue" "review_queue rows $had"
fi
meta=$(q "select key || ' ' || value || ' ' || at from meta order by key")
if [ ! -s "$REC/meta" ]; then
  printf '%s\n' "$meta" >"$REC/meta"
elif [ "$meta" = "$(cat "$REC/meta")" ]; then
  pass "migration not run again"
else
  fail "migration not run again" "meta was '$(cat "$REC/meta")', now '$meta'"
fi

# Finished tasks: their state and ledgers, and the hub's history rows (cards, case thread, items, events).
for k in "$KA" "$KB"; do
  what=$([ "$k" = "$KA" ] && echo "owner's task" || echo case)
  sent=$([ "$k" = "$KA" ] && echo final || echo message)
  got=$(jq -c '[.turn.state, .turn.outcome, .phase, [.items[] | [.id, .kind, .state]]]' <<<"$(task "$k")" 2>&1)
  if [ "$got" = '["ended","answered","answered",[["1","in","received"],["2","'"$sent"'","sent"]]]' ]; then
    pass "finished $what kept"
  else fail "finished $what kept" "$k ${got:-no row}"
  fi
done
cards=$(q "select id || ' ' || status from tasks where id in ('$KA', '$KB') order by id")
if [ "$cards" = "$(printf '%s done\n%s done' "$KA" "$KB")" ]; then pass "finished tasks' cards kept"; else
  fail "finished tasks' cards kept" "$cards"
fi
lines=$(q "select count(*) from thread where task = '$KB' and json_extract(data, '\$.state') = 'said'")
if [ "$lines" = 2 ]; then pass "case thread lines kept"; else fail "case thread lines kept" "$lines of 2"; fi
items=$(q "select group_concat(id, ' ') from (select id from items where task in ('$KA', '$KB') order by id)")
if [ "$items" = "$KA#1 $KA#2 $KB#1 $KB#2" ]; then pass "finished tasks' item rows kept"; else
  fail "finished tasks' item rows kept" "$items"
fi
events=$(q "select count(*) from events where title in ('Fix the login redirect', 'Message to Salah')")
if [ "$events" = 2 ]; then pass "history events kept"; else fail "history events kept" "$events of 2"; fi
for k in "$KB" "$KC"; do
  what=$([ "$k" = "$KB" ] && echo "finished case" || echo "case with a queued turn")
  got=$(jq -c '[.party.kind, .case.head, .case.mode, .case.private.ch]' <<<"$(task "$k")" 2>&1)
  if [ "$got" = '["colleague","own","private","'"$DM"'"]' ]; then pass "$what still a case"; else
    fail "$what still a case" "$k $got"
  fi
done

# The colleague's message that waited behind an ended turn: a waiting job (tasks.migrateTurns), or once that ran, the
# turn job its follow-up queued.
queued=$(jq -r '.queue // [] | length' <<<"$(task "$KC")" 2>&1)
if job turns "waiting-$TECH-1796200200.000500-1796200300.000700" ||
  job turns "turn-$TECH-1796200200.000500-1796200300.000700"; then pass "queued turn became a turn job"
elif [ "$queued" = 1 ]; then fail "queued turn became a turn job" "still in the task's queue, no job"
else fail "queued turn became a turn job" "gone from the task's queue ($queued) and no job, lost"
fi

# The queued review: a review job joined to its batch entry; the Python queue row and retry fields gone.
rjob=review-acme-web-42-1796200500.000900
entry=$(jq -c '.prs[]? | select(.id == "acme/web#42")' <<<"$(row review_batch)" 2>/dev/null)
if [ -n "$(row review_queue)" ]; then fail "queued review became a review job" "the review_queue row is still there"
elif ! job reviews "$rjob"; then fail "queued review became a review job" "no job $rjob; batch entry ${entry:-none}"
elif [ -n "$entry" ] && [ "$(jq -r '.job' <<<"$entry")" != "$rjob" ]; then
  fail "queued review became a review job" "its batch entry is not joined to it, $entry"
else pass "queued review became a review job"
fi
if [ -n "$entry" ] && jq -e 'has("tries") or has("retry_at")' <<<"$entry" >/dev/null; then
  fail "review entry's Python retry fields dropped" "$entry"
else pass "review entry's Python retry fields dropped"
fi

# The outbox: the recorded item a deliver job; the send.json taken, its item recorded and a deliver job too.
d=$(task "$KD")
box=$(cat "$REC/files")/outbox/$DM-1796200400000800
did=deliver-$DM-1796200400.000800
if [ "$(jq -r '.items[] | select(.id == "2") | .text' <<<"$d")" != 'Deployed v2.4.1 to staging; checks green.' ]; then
  fail "unsent outbox item became a deliver job" "item 2 is gone from the task's ledger"
elif ! job outbox "$did-2"; then fail "unsent outbox item became a deliver job" "no job $did-2"
else pass "unsent outbox item became a deliver job"
fi
three=$(jq -r '.items[] | select(.id == "3") | .text' <<<"$d")
if [ -f "$box/send.json" ]; then
  if cmp -s "$box/send.json" "$REC/send.json"; then fail "send.json taken" "still there, untaken"; else
    fail "send.json taken" "still there, changed"
  fi
elif [ "$three" != 'The changelog for v2.4.1: two fixes.' ]; then
  fail "send.json taken" "send.json is gone but its item is not in the ledger (item 3 '$three'), lost"
elif ! job outbox "$did-3"; then fail "send.json taken" "item 3 recorded, no job $did-3"
else pass "send.json taken"
fi

# The hub's asks: each file gone, and an ask job python-<file name>.
while IFS=$'\t' read -r stem what; do
  if [ -f "$HOME_DIR/asks/$stem.json" ]; then fail "hub ask ($what) became an ask job" "$stem.json is still there"
  elif ! job asks "python-$stem"; then fail "hub ask ($what) became an ask job" "$stem.json is gone, no job, lost"
  else pass "hub ask ($what) became an ask job"
  fi
done <"$REC/asks"
bad=$(q "select title || ' ' || detail from events where title like 'Could not read the hub ask%'")
if [ -z "$bad" ]; then pass "no hub ask refused"; else fail "no hub ask refused" "$bad"; fi

# Secrets and the GOWA session: same bytes, mode and owner.
while IFS=$'\t' read -r f mode sum; do
  now=$(stat -c '%a %u:%g' "$f" 2>&1)
  if [ "$now" = "$mode" ] && [ "$(sha256sum "$f" | cut -c1-64)" = "$sum" ]; then pass "${f##*/} identical"; else
    fail "${f##*/} identical" "$f is $now (was $mode), or its bytes changed"
  fi
done <"$REC/files.tsv"
session=$DATA/whatsapp/$NAME
missing=$(comm -23 "$REC/session-ls" <(find "$session" -mindepth 1 -maxdepth 1 -printf '%f\n' 2>/dev/null | sort) |
  tr '\n' ' ')
if [ "$(stat -c '%a %u:%g' "$session" 2>&1)" = "$(cat "$REC/session-dir")" ] && [ -z "$missing" ]; then
  pass "GOWA session folder intact"
else fail "GOWA session folder intact" "$(stat -c '%a %u:%g' "$session" 2>&1), missing ${missing:-none}"
fi

# Telegram's and WhatsApp's rows: every seeded value still there (a list may have grown, never lost an entry).
while IFS=$'\t' read -r k was; do
  now=$(row "$k")
  if [ -n "$now" ] && jq -en --argjson a "$was" --argjson b "$now" \
    'if ($a | type) == "array" then ($a - $b) == [] else ($a | to_entries | all(.value == $b[.key])) end' \
    >/dev/null 2>&1; then
    pass "row ${k//:/ } kept"
  else fail "row ${k//:/ } kept" "was $(printf '%s' "$was" | head -c 120), now $(printf '%s' "${now:-nothing}" | head -c 120)"
  fi
done <"$REC/transport-rows.tsv"
exit 0
