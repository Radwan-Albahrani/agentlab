#!/bin/bash
# seed-core.sh: everything but the companion's own data, on the Python cluster, in the shapes the Python code writes
# (through the hub's API and the Python services' own code wherever they have one): the hub's push, Bark, inbox,
# display, a secret and the companion's hub-kept config; the gate's session cookie; each Accounts app's keys, settings,
# companions, grants and resumer nudges; fake sign-ins; paired T3 devices; and, last (the watcher stops for it), the
# host watcher's in-flight work. What verify-core.sh needs goes to $STATE/core/.
set -euo pipefail
: "${SIM:?}" "${DATA:?}" "${STATE:?}"
# shellcheck source=lib.sh
source "$SIM/lib.sh"
OWNER=owner@example.com
HUB=http://127.0.0.1:7190
KEEP=$STATE/core
mkdir -p "$KEEP"
NOW=$(date +%s)

say() { printf 'seed-core: %s\n' "$*" >&2; }
die() {
  say "$*"
  exit 1
}

AGENT_CTR=$(docker ps --format '{{.Names}}' | grep -E '(^|[-_])netzero([-_]|$)' | grep -v -i -E 'files|browser|terminal' | head -1)
HUB_CTR=$(docker ps --format '{{.Names}}' | grep -E 'hub' | grep -v -E 'queue|valkey' | head -1)
GATE_CTR=$(docker ps --format '{{.Names}}' | grep -E 'gate' | head -1)
{ [ -n "$AGENT_CTR" ] && [ -n "$HUB_CTR" ] && [ -n "$GATE_CTR" ]; } || die "containers not found: $(docker ps --format '{{.Names}}' | tr '\n' ' ')"
AHOME=$(docker inspect "$AGENT_CTR" --format '{{range .Mounts}}{{if eq .Destination "/home/agent"}}{{.Source}}{{end}}{{end}}')
HHOME=$DATA/hostagent/home
AUID=$(stat -c %u "$AHOME")
AGID=$(stat -c %g "$AHOME")
ADDRESS=$(primary_ip)
printf 'AGENT_CTR=%s\nHUB_CTR=%s\nGATE_CTR=%s\nAHOME=%s\nHHOME=%s\nAUID=%s\nAGID=%s\nADDRESS=%s\nSEEDED=%s\n' \
  "$AGENT_CTR" "$HUB_CTR" "$GATE_CTR" "$AHOME" "$HHOME" "$AUID" "$AGID" "$ADDRESS" "$NOW" >"$KEEP/env"
say "agent $AGENT_CTR (home $AHOME, uid $AUID), hub $HUB_CTR, gate $GATE_CTR"

hub_post() {  # hub_post <path> <json>: the hub's API as the owner (the published port); fails unless it says ok
  local out
  out=$(curl -sS -m 60 -H 'Content-Type: application/json' -X POST "$HUB$1" -d "$2")
  jq -e '.ok == true' <<<"$out" >/dev/null || die "POST $1: $out"
  printf '%s\n' "$out"
}
hub_py() { docker exec -i -w /app "$HUB_CTR" python3 -; }  # the hub's own code, from stdin
agent_py() { docker exec -i -u agent -w /home/agent -e PYTHONPATH=/opt/accounts "$AGENT_CTR" python3 -; }
host_py() {  # the host agent's Accounts code, as its supervisord runs it
  HOME=$HHOME AGENT_ID=host AGENT_OWNER=$OWNER AGENT_WORKSPACE=$DATA/hostagent/workspace \
    PATH=$HHOME/.local/bin:$HHOME/.bun/bin:$DATA/hostagent/bin:$PATH PYTHONPATH=/opt/agentlab/image/accounts \
    python3 -
}

# ---- hub ------------------------------------------------------------------------------------------------------------
curl -fsS -m 30 "$HUB/api/push" >"$KEEP/push.json"
jq -e '.key | length > 40' "$KEEP/push.json" >/dev/null || die "GET /api/push made no VAPID key"
# two browsers' subscriptions: real P-256 keys, endpoints that resolve nowhere (never a 404/410 that drops them)
for n in 1 2; do
  sub=$(hub_py <<'PY'
import base64, json, os
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
b64 = lambda b: base64.urlsafe_b64encode(b).rstrip(b'=').decode()
pub = ec.generate_private_key(ec.SECP256R1()).public_key().public_bytes(
    serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
print(json.dumps({'p256dh': b64(pub), 'auth': b64(os.urandom(16))}))
PY
  )
  hub_post /api/push/subscribe "{\"subscription\": {\"endpoint\": \"https://push.invalid/sim-device-$n\", \"keys\": $sub}}" >/dev/null
done
hub_post /api/notify/minutes '{"minutes": 7}' >/dev/null
curl -fsS -m 30 "$HUB/api/notifications" | jq -e '.settings.muted' >/dev/null || hub_post /api/notify/mute '{}' >/dev/null
hub_post /api/notify/enckey '{"key": "SimFakeEncKey016"}' >/dev/null
# the device key (the API wants Bark to know it) and two pushes in the history, through bark.send with Bark unreachable
hub_py <<PY
import notify.bark as bark
import notify.settings as settings
settings.update('$OWNER', device_key='SimFakeBarkDeviceKey')
bark.BARK = 'http://bark.invalid'
bark.post = lambda payload: (False, 'sim: no Bark server')
bark.send('$OWNER', 'netzero · Done', 'Fixed the flaky test', 'sim-project', kind='done', profile='netzero')
bark.send('$OWNER', 'Agents · Test', 'If you can read this, agent notifications work.', 'Sent from the hub')
PY
hub_post /api/inbox/snooze "{\"key\": \"sim:companion:leafy:case-1\", \"until\": $((NOW + 5 * 86400))}" >/dev/null
hub_post /api/inbox/snooze "{\"key\": \"sim:agent:netzero:chat-2\", \"until\": $((NOW + 2 * 86400))}" >/dev/null
hub_post /api/display/mode '{"key": "overview.now", "value": "present"}' >/dev/null
hub_post /api/display/mode '{"key": "agent.env", "value": "show"}' >/dev/null
hub_post /api/display/presenting '{"on": false}' >/dev/null
[ -f "$DATA/secrets/sim-note.txt" ] || hub_post /api/secrets/create '{"name": "sim-note.txt", "value": "fake value one"}' >/dev/null
hub_post /api/secrets/save '{"name": "sim-note.txt", "value": "fake value two"}' >/dev/null
# the companion's config.db, the hub's to write: a notice preference, a rule and instructions
hub_post /api/companions/leafy/notice '{"kind": "finished", "dest": "home"}' >/dev/null
curl -fsS -m 30 "$HUB/api/companions/leafy/routing" | jq -e '[.rules[].note] | index("sim: reviews for others wait for me")' >/dev/null ||
  hub_post /api/companions/leafy/rule \
  '{"match": {"work": ["review"], "by": "person"}, "action": {"do": "approval"}, "enabled": true, "note": "sim: reviews for others wait for me"}' >/dev/null
hub_post /api/companions/leafy/instructions '{"scope": "companion", "text": "Sim: keep answers short."}' >/dev/null
curl -fsS -m 30 "$HUB/api/companions/leafy/routing" >"$KEEP/routing.json"

# ---- gate: a session cookie minted by the Python gate with its own key, for the hub's and the domain's hosts --------
docker exec -i "$GATE_CTR" python3 - "$NOW" >"$STATE/gate-cookie.json" <<'PY'
import json, os, sys
from gate.oidc import SESSION, SignIn
now = int(sys.argv[1])
s = SignIn(os.environ['GATE_SECRETS'])
assert s.secrets.get('key'), 'no session key'
out = {'time': now, 'email': 'owner@example.com', 'secrets': os.environ['GATE_SECRETS'], 'cookies': {}}
for host in ('simlab.example.test', 'hub.simlab.example.test'):
    header = s.session_cookie('owner@example.com', host, now)
    value = header.split(';')[0][len(SESSION) + 1:]
    assert s.session_email(value, host) == 'owner@example.com'
    out['cookies'][host] = value
print(json.dumps(out))
PY
jq -e '.cookies | length == 2' "$STATE/gate-cookie.json" >/dev/null || die "no gate cookie minted"
docker inspect "$GATE_CTR" --format '{{range .Mounts}}{{if eq .Destination "/run/agentlab-gate"}}{{.Source}}{{end}}{{end}}' \
  >"$KEEP/gate-secrets-dir"

# ---- Accounts: keys, settings, companions, grants (the agent through its container, the host agent on the host) ----
# The agent: its companions.json made by the Python Docket (save_persona), docket.json's mcp_tools, two grants.
agent_py <<'PY'
import docket, docketmcp, codemode
docketmcp.key()
had = next((p['id'] for p in docket.personas() if p['handle'] == 'sim-reviewer'), '')
docket.save_persona({'id': had, 'name': 'Sim Reviewer', 'handle': 'sim-reviewer', 'role': 'Reviews pull requests',
                     'prompt': 'Review carefully.', 'tools': ['search_issues', 'get_issue', 'comment'],
                     'color': '#22aa66'})
docket.set_settings({'mcp_tools': ['search_issues', 'get_issue', 'board_info', 'comment', 'move_issue']})
pid = next(p['id'] for p in docket.personas() if p['handle'] == 'sim-reviewer')
docket.grant('thread-sim-companion-1', pid)
docket.grant('thread-sim-companion-2', pid)
PY
# settings.json as codemode writes it (code_mode off, nothing started)
agent_py <<'PY'
import json, util, codemode
util.write_atomic(codemode.SETTINGS, json.dumps({**util.read_json(codemode.SETTINGS, {}), 'code_mode': False}, indent=1))
PY
sha256sum "$AHOME/.config/agent/settings.json" | cut -c1-64 >"$KEEP/settings-agent.sha"
stat -c '%a %u:%g' "$AHOME/.config/agent/settings.json" >"$KEEP/settings-agent.meta"
# The host agent: docket-personas.json from before the MCP tools only (no companions.json: the TS migration makes it,
# unless the Python Docket read its companions first), its docket-mcp key, docket.json's mcp_tools, a grant.
install -d -m 0700 "$HHOME/.config/agent"
rm -f "$HHOME/.config/agent/companions.json"
cat >"$HHOME/.config/agent/docket-personas.json" <<'JSON'
[
 {"id": "a1b2c3d4e5f6", "name": "Sim Triage", "handle": "sim-triage", "role": "Sorts new issues", "prompt": "", "model": "default", "tools": ["status", "labels", "subissues"], "connectors": [], "color": "#5e6ad2", "container": "", "created": 1764700000.0}
]
JSON
host_py <<'PY'
import sqlite3, time, docket, docketmcp
docketmcp.key()
docket.set_settings({'mcp_tools': ['search_issues', 'get_issue', 'board_info']})
# straight into the table: docket.grant() would read the personas and migrate them before the TS app can
with docket._db() as conn:
    conn.execute('insert or replace into grants (thread, companion, at) values (?, ?, ?)',
                 ('thread-sim-host-1', 'a1b2c3d4e5f6', time.time()))
PY
[ -e "$HHOME/.config/agent/companions.json" ] && note "the Python Docket made the host agent's companions.json already"

# ---- the resumer: the agent's T3 gets two chats a usage limit stopped, so its Python resumer schedules their nudges;
# the host agent's has no agent-t3 (its resumer never looks), so its record is made with the resumer's own code -----
limited_chats() {  # python for T3's db at argv[1]
  cat <<'PY'
import json, sqlite3, sys, time
from datetime import datetime, timezone
stamp = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'
conn = sqlite3.connect(sys.argv[1], timeout=30)
def put(table, row):
    cols = conn.execute(f'pragma table_info({table})').fetchall()
    for _, name, typ, notnull, default, pk in cols:
        if name not in row and notnull and default is None:
            row[name] = '{}' if name.endswith('_json') else 0 if 'INT' in (typ or '').upper() else ''
    keys = [c[1] for c in cols if c[1] in row]
    conn.execute(f'insert or replace into {table} ({",".join(keys)}) values ({",".join("?" * len(keys))})',
                 [row[k] for k in keys])
now = time.time()
project = (conn.execute('select project_id from orchestration_v2_projection_threads limit 1').fetchone() or ['sim'])[0]
for n, how in ((1, 'error'), (2, 'text')):
    thread, run, stopped = f'thread-sim-agent-limited-{n}', f'run-sim-agent-{n}', now - 600 * n
    put('orchestration_v2_projection_threads', {
        'thread_id': thread, 'project_id': project, 'title': f'Sim chat a limit stopped ({how})',
        'default_provider': 'claudeAgent', 'runtime_mode': 'full-access', 'interaction_mode': 'default',
        'created_at': stamp(stopped - 3600), 'updated_at': stamp(stopped), 'payload_json': json.dumps({})})
    put('orchestration_v2_projection_runs', {
        'run_id': run, 'thread_id': thread, 'status': 'failed' if how == 'error' else 'completed',
        'requested_at': stamp(stopped - 300), 'completed_at': stamp(stopped)})
    if how == 'error':
        payload = {'runId': run, 'title': 'Usage limit', 'failure': {
            'class': 'usage_limit', 'resetAt': stamp(now + 2 * 86400), 'message': 'Claude usage limit reached'}}
    else:
        payload = {'runId': run, 'text': "You've hit your limit · resets in 3 days"}
    put('orchestration_v2_projection_turn_items', {
        'turn_item_id': f'item-sim-agent-{n}', 'thread_id': thread, 'ordinal': 1,
        'type': 'error' if how == 'error' else 'assistant_message', 'status': 'completed',
        'payload_json': json.dumps(payload)})
conn.commit()
PY
}
limited_chats | docker exec -i -u agent "$AGENT_CTR" python3 - /home/agent/.t3/userdata/statev2.sqlite
host_py <<'PY'
import time, resumer
now = time.time()
stopped = [{'run': f'run-sim-host-{n}', 'thread': f'thread-sim-host-limited-{n}', 'title': f'Sim host chat {n}',
            'stopped': now - 600 * n, 'resets_at': now + 2 * 86400 if n == 1 else None} for n in (1, 2)]
with resumer._lock:
    nudges = resumer._load(now)
    resumer.plan(stopped, nudges, now)
    resumer._save(nudges)
PY
nudges_of() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(sum(1 for n in d.values() if n["state"] in ("scheduled","failed")))' "$1" 2>/dev/null || echo 0; }
deadline=$((NOW + 300))
while [ "$(nudges_of "$AHOME/.local/state/agent/nudges.json")" -lt 2 ]; do
  [ "$(date +%s)" -lt "$deadline" ] || die "the agent's Python resumer scheduled no nudges: $(cat "$AHOME/.local/state/agent/nudges.json" 2>&1)"
  sleep 5
done
# one nudge T3 refused twice already: the resumer's own move(), as its loop does it
fail_one='
import time, resumer
with resumer._lock:
    nudges = resumer._load(time.time())
    n = next(n for n in nudges.values() if n["run"].endswith("-2"))
    resumer.move(n, "failed", time.time(), "sim: T3 refused it")
    n["tries"] = 2
    resumer._save(nudges)
'
agent_py <<<"$fail_one"
host_py <<<"$fail_one"

# ---- fake sign-ins, as the CLIs leave them (0600 files in 0700 folders), and the old test venvs -------------------
signins() {  # signins <home> <uid> <gid>
  local home=$1 uid=$2 gid=$3 f
  install -d -m 0700 -o "$uid" -g "$gid" "$home/.claude" "$home/.codex" "$home/.config/gh"
  cat >"$home/.claude/.credentials.json" <<'JSON'
{"claudeAiOauth":{"accessToken":"sk-ant-oat01-SIMFAKEACCESS","refreshToken":"sk-ant-ort01-SIMFAKEREFRESH","expiresAt":4102444800000,"scopes":["user:inference","user:profile"],"subscriptionType":"max"}}
JSON
  cat >"$home/.codex/auth.json" <<'JSON'
{
  "OPENAI_API_KEY": null,
  "tokens": {
    "id_token": "eyJhbGciOiJub25lIn0.eyJlbWFpbCI6InNpbUBleGFtcGxlLmNvbSJ9.",
    "access_token": "sim-fake-access",
    "refresh_token": "sim-fake-refresh",
    "account_id": "sim-account"
  },
  "last_refresh": "2099-01-01T00:00:00Z"
}
JSON
  cat >"$home/.config/gh/hosts.yml" <<'YAML'
github.com:
    users:
        sim-owner:
            oauth_token: gho_SIMFAKETOKEN0000000000000000000000
    git_protocol: https
    oauth_token: gho_SIMFAKETOKEN0000000000000000000000
    user: sim-owner
YAML
  for f in .claude/.credentials.json .codex/auth.json .config/gh/hosts.yml; do
    chown "$uid:$gid" "$home/$f"
    chmod 0600 "$home/$f"
  done
}
signins "$AHOME" "$AUID" "$AGID"
signins "$HHOME" 0 0
# as the agent's `companion test` made it: every folder the agent's
for d in companion-test companion-test/leafy companion-test/leafy/bin; do
  install -d -m 0755 -o "$AUID" -g "$AGID" "$AHOME/.cache/$d"
done
printf 'home = /usr/bin\nversion = 3.12\n' >"$AHOME/.cache/companion-test/leafy/pyvenv.cfg"
chown "$AUID:$AGID" "$AHOME/.cache/companion-test/leafy/pyvenv.cfg"

# ---- paired devices: a pairing link from the hub's Pair button, redeemed as a browser would -------------------------
pair() {  # pair <hub agent id> <T3 base url> <name>
  local made token
  made=$(hub_post "/api/agents/$1/pair" '{"kind": "browser", "label": "Sim iPhone"}')
  token=$(jq -r '.message.token // empty' <<<"$made")
  [ -n "$token" ] || die "no pairing token for $1: $made"
  curl -sS -m 30 -D "$KEEP/pair-$3.headers" -o "$KEEP/pair-$3.json" -H 'Content-Type: application/json' \
    -X POST "$2/api/auth/browser-session" -d "{\"credential\": \"$token\"}"
  jq -e '.authenticated == true' "$KEEP/pair-$3.json" >/dev/null || die "T3 did not pair $1: $(cat "$KEEP/pair-$3.json")"
  grep -i '^set-cookie:' "$KEEP/pair-$3.headers" | head -1 | sed -E 's/^[Ss]et-[Cc]ookie: *//; s/;.*//' | tr -d '\r' \
    >"$KEEP/pair-$3.cookie"
  printf '%s\n' "$2" >"$KEEP/pair-$3.url"
  curl -fsS -m 30 -H "Cookie: $(cat "$KEEP/pair-$3.cookie")" "$2/api/auth/session" >"$KEEP/pair-$3.session"
  jq -e '.authenticated == true' "$KEEP/pair-$3.session" >/dev/null || die "the paired $3 session is not signed in"
}
pair netzero http://127.0.0.1:7101 agent
pair host "http://$ADDRESS:7181" host

# ---- what must keep its bytes, mode and owner ------------------------------------------------------------------------
{
  for f in "$DATA"/hub/data/push/vapid.pem "$DATA"/hub/data/push/*.json "$DATA"/hub/data/notify/*.json \
    "$DATA"/hub/data/inbox/*.json "$DATA"/hub/data/display.json "$DATA"/companions/leafy/settings.json \
    "$DATA"/secrets/sim-note.txt "$(cat "$KEEP/gate-secrets-dir")"/session.key; do
    [ -f "$f" ] && echo "$f"
  done
  for h in "$AHOME" "$HHOME"; do
    for f in .config/agent/bridge-key .config/agent/docket-mcp-key .config/agent/companions.json \
      .config/agent/docket.json .config/agent/docket-personas.json .config/agent/env .config/agent/mcp.json \
      .config/agent/onboarded .claude/.credentials.json .codex/auth.json .config/gh/hosts.yml; do
      [ -f "$h/$f" ] && echo "$h/$f"
    done
  done
} | sort -u | while read -r f; do
  printf '%s\t%s\t%s\n' "$f" "$(sha256sum "$f" | cut -c1-64)" "$(stat -c '%a %u:%g' "$f")"
done >"$KEEP/files.tsv"
[ -f "$DATA/hub/data/push/vapid.pem" ] || die "no VAPID key at $DATA/hub/data/push"

# ---- the host watcher's in-flight work: stopped first (and off at boot, for a seeded disk kept for later), as if the
# update came right after these were made; the update's units step enables and starts it again -------------------------
systemctl disable -q --now agentlab-watch.service
JOB=$(hub_py <<'PY'
from store import jobs
print(jobs.submit('agent.set', {'id': 'netzero', 'cpus': '2'}, 'owner@example.com'))
PY
)
printf '%s\n' "$JOB" >"$KEEP/job-id"
hub_py <<<'from store import watch; watch.request("rescan")'
docker exec -i -u agent "$AGENT_CTR" python3 - <<'PY'
import json, os, time
folder = os.path.expanduser('~/.agentlab/requests')
os.makedirs(folder, exist_ok=True)
path = os.path.join(folder, 'start~companion~leafy')
with open(os.open(path + '.tmp', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
    json.dump({'at': time.time()}, f)
os.replace(path + '.tmp', path)
PY
rm -f "$AHOME/.agentlab/results/start~companion~leafy.json"
ls "$DATA/hub/watch/jobs/queue/$JOB.json" "$DATA/hub/watch/requests/rescan" "$AHOME/.agentlab/requests/start~companion~leafy" >/dev/null
cp "$AHOME/.local/state/agent/nudges.json" "$KEEP/nudges-agent.json"
cp "$HHOME/.local/state/agent/nudges.json" "$KEEP/nudges-host.json"
say "seeded; the host watcher is stopped with job $JOB, a rescan and an agent request in flight"
