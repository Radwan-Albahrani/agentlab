#!/bin/bash
# verify-core.sh: after the update to TypeScript, what seed-core.sh seeded is still there as it was, or became what
# the TypeScript migrations make of it. Prints PASS <name> or FAIL <name>: <detail> lines; always exits 0, and a
# second run checks the same (it changes nothing).
# the check functions run through expect; jq's $k is jq's own variable
# shellcheck disable=SC2317,SC2329,SC2016
set -uo pipefail
: "${DATA:?}" "${STATE:?}"
KEEP=$STATE/core
HUB=http://127.0.0.1:7190
BUN=/opt/agentlab/bun/current/bun
RELEASE=/opt/agentlab/releases/current
VALKEY_CLI=/opt/agentlab/valkey/valkey-cli
OWNER=owner@example.com
if [ ! -f "$KEEP/env" ]; then
  echo "FAIL core seeded: no $KEEP/env (seed-core.sh did not run)"
  exit 0
fi
# shellcheck source=/dev/null
source "$KEEP/env"
AGENT_CTR=$(docker ps --format '{{.Names}}' | grep -E '(^|[-_])netzero([-_]|$)' | grep -v -i -E 'files|browser|terminal' | head -1)
WATCH=$DATA/hub/watch
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

ok() { echo "PASS $1"; }
bad() { echo "FAIL $1: $(printf '%s' "$2" | tr '\n' ' ' | cut -c1-300)"; }
expect() {  # expect <name> <command...>: PASS when it succeeds, else FAIL with its output
  local name=$1 out
  shift
  if out=$("$@" 2>&1); then ok "$name"; else bad "$name" "$out"; fi
}
get() { curl -sS -m 30 -o "$TMP/$2" -w '%{http_code}' "$HUB$1"; }  # get <path> <file> -> HTTP status
jqf() { jq -e "$1" "$2" >/dev/null 2>&1 || { echo "$1 is not true of $(head -c 300 "$2")"; return 1; }; }
keyed() { jq -e --arg k "$2" "$1" "$3" >/dev/null 2>&1 || { echo "$1 ($2) is not true of $(head -c 300 "$3")"; return 1; }; }
same() {  # same <file> <sha256> <mode uid:gid>
  [ -f "$1" ] || { echo "gone"; return 1; }
  local sha meta
  sha=$(sha256sum "$1" | cut -c1-64)
  meta=$(stat -c '%a %u:%g' "$1")
  [ "$sha" = "$2" ] || { echo "bytes changed"; return 1; }
  [ "$meta" = "$3" ] || { echo "was $3, is $meta"; return 1; }
}
gone() { [ ! -e "$1" ] || { echo "$1 is still there"; return 1; }; }
there() { [ -e "$1" ] || { echo "$1 is missing"; return 1; }; }
has_step() { jq -e --arg s "$2" 'if type == "object" then has($s) else false end' "$1" >/dev/null 2>&1 || {
  echo "$1 has no $2: $(head -c 300 "$1" 2>&1)"
  return 1
}; }
agent_valkey() { docker exec -u 0 "$AGENT_CTR" valkey-cli -s /run/agent/queue.sock --raw "$@"; }
host_valkey() { "$VALKEY_CLI" -s "$DATA/hostagent/run/queue.sock" --raw "$@"; }
watch_valkey() { "$VALKEY_CLI" -s /run/agentlab/queue.sock --raw "$@"; }

# ---- kept as they are: bytes, mode and owner --------------------------------------------------------------------------
while IFS=$'\t' read -r f sha meta; do
  # Claude Code refreshes its own sign-in (with fake tokens it blanks them): only its mode and owner must hold
  case $f in */.claude/.credentials.json) sha=$(sha256sum "$f" 2>/dev/null | cut -c1-64) ;; esac
  expect "kept as is: ${f#"$DATA"/}" same "$f" "$sha" "$meta"
done <"$KEEP/files.tsv"

# ---- the hub ----------------------------------------------------------------------------------------------------------
code=$(get /api/overview overview.json)
if [ "$code" = 200 ]; then ok "hub: /api/overview answers"; else bad "hub: /api/overview answers" "HTTP $code"; fi
code=$(get /api/push push.json)
expect "hub: the same VAPID key and both push subscriptions (HTTP $code)" \
  jqf ".key == \"$(jq -r .key "$KEEP/push.json")\" and .devices == 2" "$TMP/push.json"
expect "hub: push subscriptions file lists both endpoints" \
  jqf '[.[].endpoint] | sort == ["https://push.invalid/sim-device-1", "https://push.invalid/sim-device-2"]' \
  "$DATA/hub/data/push/$OWNER.json"
code=$(get /api/notifications notifications.json)
expect "hub: Bark settings (HTTP $code)" jqf '.settings.deviceKey == "SimFakeBarkDeviceKey" and .settings.minMinutes == 7
  and .settings.muted == true and .settings.encKey == "SimFakeEncKey016"' "$TMP/notifications.json"
expect "hub: Bark history" jqf '[.recent[].title] | index("netzero · Done · sim-project") != null
  and index("Agents · Test · Sent from the hub") != null' "$TMP/notifications.json"
expect "hub: inbox snoozes" jqf '.snoozed | has("sim:companion:leafy:case-1") and has("sim:agent:netzero:chat-2")' \
  "$TMP/overview.json"
code=$(get /api/display display.json)
expect "hub: display settings (HTTP $code)" jqf '.presenting == false and ([.groups[].items[] | {(.key): .mode}] | add
  | .["overview.now"] == "present" and .["agent.env"] == "show")' "$TMP/display.json"
code=$(get '/api/secrets/value?name=sim-note.txt' secret.json)
expect "hub: the secret's value (HTTP $code)" jqf '.value | rtrimstr("\n") == "fake value two"' "$TMP/secret.json"
code=$(get '/api/secrets/versions?name=sim-note.txt' versions.json)
expect "hub: the secret's earlier version (HTTP $code)" jqf '.versions | length >= 1' "$TMP/versions.json"
code=$(get /api/companions/leafy/routing routing.json)
expect "hub: leafy's notice preference and rule (HTTP $code)" jqf '.notices.finished == "home"
  and ([.rules[] | select(.note == "sim: reviews for others wait for me" and .action.do == "approval")] | length == 1)
  and (.broken | length == 0)' "$TMP/routing.json"
expect "hub: leafy's rule id is the Python one" keyed '[.rules[].id] | index($k) != null' \
  "$(jq -r '.rules[] | select(.note | startswith("sim:")) | .id' "$KEEP/routing.json")" "$TMP/routing.json"
code=$(get /api/companions/leafy/instructions instructions.json)
expect "hub: leafy's instructions (HTTP $code)" jqf '.instructions.companion == "Sim: keep answers short."' \
  "$TMP/instructions.json"
expect "hub: config.db migration recorded" has_step "$DATA/hub/data/.migrations.json" config-db-drizzle
expect "hub: config.db's Python copy kept" bash -c "ls '$DATA'/companions/leafy/.pre-ts-hub/*/config.db"
expect "hub: config.db has drizzle's journal and the Python rows" bash -c "
  sqlite3 -readonly '$DATA/companions/leafy/config.db' 'select count(*) from __drizzle_migrations' | grep -qv '^0$' &&
  sqlite3 -readonly '$DATA/companions/leafy/config.db' \"select count(*) from routing_rules where note like 'sim:%'\" | grep -qx 1"

# ---- the gate: the TypeScript SignIn takes the Python gate's cookie, with the same key file --------------------------
cat >"$TMP/gate.ts" <<TS
import { readFileSync } from 'node:fs';
import { Provider, SignIn } from '$RELEASE/apps/gate/src/oidc.ts';
const minted = JSON.parse(readFileSync('$STATE/gate-cookie.json', 'utf8'));
const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return quiet; } };
const at = (offset: number) => new SignIn(process.argv[2]!, new Provider(quiet as never), () => minted.time + offset);
const bad: string[] = [];
const hosts = Object.keys(minted.cookies);
for (const host of hosts) {
  const value = minted.cookies[host];
  if (at(60).sessionEmail(value, host) !== minted.email) bad.push(\`not accepted for \${host}\`);
  for (const other of hosts) if (other !== host && at(60).sessionEmail(value, other) !== '') bad.push(\`\${host}'s accepted for \${other}\`);
  if (at(12 * 3600 + 5).sessionEmail(value, host) !== '') bad.push(\`\${host}'s accepted after it expired\`);
}
console.log(bad.join('; '));
process.exit(bad.length ? 1 : 0);
TS
gate_dir=$(cat "$KEEP/gate-secrets-dir")
expect "gate: the TypeScript gate accepts the Python gate's session cookie" "$BUN" "$TMP/gate.ts" "$gate_dir"
gate_ctr=$(docker ps --format '{{.Names}}' | grep -E 'gate' | head -1)
expect "gate: its container still reads the same key folder" bash -c "
  [ \"\$(docker inspect '$gate_ctr' --format '{{range .Mounts}}{{if eq .Destination \"/run/agentlab-gate\"}}{{.Source}}{{end}}{{end}}')\" = '$gate_dir' ]"

# ---- Accounts (the agent, then the host agent) -----------------------------------------------------------------------
resume_jobs() {  # resume_jobs <name> <backup nudges.json> <valkey function>
  local name=$1 file=$2 cli=$3 run tries id data opts n=0
  [ -f "$file" ] || { bad "$name: Python nudges backed up" "no $file"; return; }
  while IFS=$'\t' read -r run tries; do
    n=$((n + 1))
    id="resume-${run//:/_}"
    data=$("$cli" HGET "agentlab:agent:$id" data 2>&1)
    opts=$("$cli" HGET "agentlab:agent:$id" opts 2>&1)
    if jq -e --arg r "$run" '.run == $r' <<<"$data" >/dev/null 2>&1 &&
      jq -e --argjson a "$((5 - tries > 1 ? 5 - tries : 1))" '.attempts == $a' <<<"$opts" >/dev/null 2>&1; then
      ok "$name: nudge $run is resume job $id (attempts $((5 - tries)))"
    else
      bad "$name: nudge $run is resume job $id" "data $data opts $opts"
    fi
  done < <(jq -r 'to_entries[] | .value | select(.state == "scheduled" or .state == "failed") | [.run, .tries] | @tsv' "$file")
  if [ "$n" -ge 2 ]; then ok "$name: both stopped chats were still to be nudged"; else
    bad "$name: both stopped chats were still to be nudged" "$n in $(head -c 300 "$file")"
  fi
}
accounts() {  # accounts <name> <home> <valkey function> <expected docket_tools json>
  local name=$1 home=$2 cli=$3 tools=$4 state=$2/.local/state/agent/accounts
  for s in nudges-to-jobs companions-from-personas own-docket-tools grants; do
    expect "$name: migration $s recorded" has_step "$state/.migrations.json" "$s"
  done
  expect "$name: the Python nudges.json is gone" gone "$home/.local/state/agent/nudges.json"
  resume_jobs "$name" "$state/.pre-ts/nudges-to-jobs/nudges.json" "$cli"
  expect "$name: settings.json has the agent's own Docket tools" jqf ".docket_tools == $tools" \
    "$home/.config/agent/settings.json"
}
accounts agent "$AHOME" agent_valkey '["search_issues","get_issue","board_info","move_issue","comment"]'
expect "agent: settings.json keeps code_mode and its mode and owner" bash -c "
  jq -e '.code_mode == false' '$AHOME/.config/agent/settings.json' >/dev/null &&
  [ \"\$(stat -c '%a %u:%g' '$AHOME/.config/agent/settings.json')\" = '$(cat "$KEEP/settings-agent.meta")' ]"
expect "agent: settings.json's Python copy kept as it was" same \
  "$AHOME/.local/state/agent/accounts/.pre-ts/own-docket-tools/settings.json" "$(cat "$KEEP/settings-agent.sha")" \
  "$(cat "$KEEP/settings-agent.meta")"
pid=$(jq -r '.[] | select(.handle == "sim-reviewer") | .id' "$AHOME/.config/agent/companions.json" 2>/dev/null)
expect "agent: grants in runs.db" bash -c "[ \"\$(sqlite3 -readonly '$AHOME/.local/state/agent/accounts/runs.db' \
  \"select thread || '=' || companion from grants where thread like 'thread-sim-companion-%' order by thread\" | tr '\n' ' ')\" \
  = 'thread-sim-companion-1=$pid thread-sim-companion-2=$pid ' ]"

accounts "host agent" "$HHOME" host_valkey '["search_issues","get_issue","board_info"]'
expect "host agent: companions.json made from docket-personas.json" jqf '[.[] | select(.handle == "sim-triage")][0].tools
  == ["search_issues","get_issue","board_info","update_issue","move_issue","create_sub_issue"]' \
  "$HHOME/.config/agent/companions.json"
expect "host agent: docket-personas.json left as it was" there "$HHOME/.config/agent/docket-personas.json"
expect "host agent: grant in runs.db" bash -c "sqlite3 -readonly '$HHOME/.local/state/agent/accounts/runs.db' \
  \"select companion from grants where thread = 'thread-sim-host-1'\" | grep -qx a1b2c3d4e5f6"

# ---- the agent's tools: the Python test venvs go, once ------------------------------------------------------------------
expect "agent tools: ~/.cache/companion-test removed" gone "$AHOME/.cache/companion-test"
expect "agent tools: migration recorded" jqf '.done | index("0001-drop-python-test-venvs") != null' \
  "$AHOME/.local/state/agent/tools/.migrations.json"

# ---- paired T3 devices: the browser session still signed in, and listed on the hub ---------------------------------
for who in agent host; do
  url=$(cat "$KEEP/pair-$who.url")
  curl -sS -m 30 -H "Cookie: $(cat "$KEEP/pair-$who.cookie")" "$url/api/auth/session" >"$TMP/session-$who.json"
  expect "T3 ($who): the paired browser is still signed in" keyed '.authenticated == true and .sessionId == $k' \
    "$(jq -r .sessionId "$KEEP/pair-$who.session")" "$TMP/session-$who.json"
done
code=$(get /api/agents/netzero/devices devices-agent.json)
expect "hub: the agent's paired device listed (HTTP $code)" jqf '[.. | objects | select(.label? == "Sim iPhone")] | length >= 1' \
  "$TMP/devices-agent.json"
code=$(get /api/agents/host/devices devices-host.json)
expect "hub: the host agent's paired device listed (HTTP $code)" jqf '[.. | objects | select(.label? == "Sim iPhone")] | length >= 1' \
  "$TMP/devices-host.json"

# ---- the host watcher's in-flight work ---------------------------------------------------------------------------------
job=$(cat "$KEEP/job-id")
for s in running-jobs manage-queue hub-requests agent-requests; do
  expect "host: migration $s recorded" has_step "$WATCH/.migrations.json" "$s"
done
expect "host: the queued job file taken" gone "$WATCH/jobs/queue/$job.json"
expect "host: the queued job file backed up" there "$WATCH/.pre-ts/manage-queue/$job.json"
watch_valkey HGET "agentlab:host:manage-$job" data >"$TMP/manage.json" 2>&1
expect "host: the queued job is manage job manage-$job" jqf '.job == {"op": "agent.set", "id": "netzero", "cpus": "2"}
  and .by == "owner@example.com"' "$TMP/manage.json"
failed_reason=$(watch_valkey HGET "agentlab:host:manage-$job" failedReason 2>&1)
finished=$(watch_valkey HGET "agentlab:host:manage-$job" finishedOn 2>&1)
if [ -n "$finished" ] && [ -z "$failed_reason" ]; then ok "host: manage-$job ran to its end"; else
  bad "host: manage-$job ran to its end" "finishedOn '$finished' failedReason '$failed_reason'"
fi
expect "host: the hub's rescan request taken" gone "$WATCH/requests/rescan"
expect "host: the hub's rescan request backed up" jqf 'index("rescan") != null' "$WATCH/.pre-ts/hub-requests/names.json"
req='start~companion~leafy'
expect "host: the agent's old-form request taken" gone "$AHOME/.agentlab/requests/$req"
expect "host: the agent's old-form request backed up" there "$WATCH/.pre-ts/agent-requests/netzero/$req.json"
expect "host: the agent's request answered in the old form" jqf ".ok == true and .action == \"start\"
  and .companion == \"leafy\" and .at > $SEEDED" "$AHOME/.agentlab/results/$req.json"
exit 0
