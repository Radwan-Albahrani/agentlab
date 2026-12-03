#!/bin/bash
# seed-companion.sh: Leafy's data on the Python cluster, as the Python companion (9ea0337) keeps it: its chat apps'
# secrets, a GOWA session, Telegram's offset and logs (tg:*), WhatsApp's rows (wa:*), two finished tasks with their
# history, a case whose colleague's message waits behind an ended turn, a queued review, an unsent outbox item and
# send.json, and two hub asks. companion.db is written by the companion's own modules (bot.state, bot.ledger,
# bot.machine, companion.Companion) in a one-off container of its image; what it records is in $STATE/companion/.
set -euo pipefail
# shellcheck source=lib.sh
source "$SIM/lib.sh"
NAME=leafy
PROJECT=agentlab-companion-$NAME
SECRETS=$DATA/secrets/companions/$NAME
SESSION=$DATA/whatsapp/$NAME
REC=$STATE/companion
mkdir -p "$REC"

container() {  # container <service>: the companion stack's container of that service
  docker ps -aq --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=$1" |
    head -1
}
comp=$(container companion)
[ -n "$comp" ] || { echo "no container of $PROJECT's companion service" >&2; exit 1; }

# Fake chat-app secrets, through agentctl as the owner sets them (0600, the agent's uid).
set_secret() { printf '%s' "$2" | "${CHECKOUT:-/opt/agentlab}/cli/agentctl" secret set "companion/$NAME/$1" >/dev/null; }
set_secret owner.txt U0SIMOWNER1
set_secret bot-token.txt xoxb-sim-000000000000-000000000000-SIMSIMSIMSIMSIMSIMSIMSIM
set_secret app-token.txt xapp-1-SIM000000000-0000000000000-simsimsimsimsimsimsimsimsimsimsimsimsimsim
set_secret user-token.txt xoxp-sim-000000000000-000000000000-000000000000-simsimsimsimsimsimsimsimsimsimsi
set_secret telegram-owner.txt 123456789
set_secret telegram-bot-token.txt 123456:SIM-simsimsimsimsimsimsimsimsimsimsim
for f in owner.txt bot-token.txt app-token.txt user-token.txt telegram-owner.txt telegram-bot-token.txt \
  whatsapp-gowa.env agent-key.txt; do
  [ -f "$SECRETS/$f" ] || { echo "$SECRETS/$f missing" >&2; exit 1; }
done

# The host watcher restarts the companion on a changed secret (every 30 s): let it, before stopping it for good.
seen() {  # the watcher has applied every secret of the companion as it is now (its state.json has their sha256)
  local f
  for f in "$SECRETS"/*; do
    [ "$(jq -r --arg k "companions/$NAME/${f##*/}" '.secrets[$k] // ""' "$DATA/hub/watch/state.json" 2>/dev/null)" = \
      "$(sha256sum "$f" | cut -c1-64)" ] || return 1
  done
}
for _ in $(seq 1 40); do seen && break; sleep 3; done
seen || echo "the host watcher did not take the new secrets within 2 minutes; going on" >&2

# Stopped from here on, and left stopped: the update recreates it, and a running Python companion would take the
# in-flight items (queued turn, outbox, asks) before the update could carry them over.
gowa=$(container whatsapp)
docker stop -t 30 "$comp" ${gowa:+"$gowa"} >/dev/null

# A linked phone's session, as GOWA keeps it in its storages folder (fake bytes; GOWA's own files stay as they are).
install -d -m 0700 -o 1000 -g 1000 "$SESSION"
head -c 4096 /dev/urandom >"$SESSION/sim-device-session.bin"
chown 1000:1000 "$SESSION/sim-device-session.bin"
chmod 0600 "$SESSION/sim-device-session.bin"

files=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/files"}}{{.Source}}{{end}}{{end}}' "$comp")
image=$(docker inspect -f '{{.Config.Image}}' "$comp")
if [ -z "$files" ] || [ -z "$image" ]; then
  echo "the companion container has no /files mount or image" >&2
  exit 1
fi
echo "$files/$NAME" >"$REC/files"
envs=()
while IFS= read -r e; do
  case $e in COMPANION_* | TZ=*) envs+=(-e "$e") ;; esac
done < <(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$comp")

docker run --rm -i --network none --user 1000:1000 --volumes-from "$comp" "${envs[@]}" \
  -e PYTHONPATH=/app -e PYTHONDONTWRITEBYTECODE=1 -w /app --entrypoint python3 "$image" - <<'PY'
import json
import os
import time

from bot import ledger, machine
from bot.config import COMP, FILES
from bot.state import SHAPE, _load, new_task, save, state

OWNER, SALAH, DM, TECH = 'U0SIMOWNER1', 'U0SIMSALAH2', 'D0SIMOWNER1', 'C0SIMTECH01'
ROUTE = {'project': '/workspace/platform', 'by': 'default', 'why': 'nothing named a project'}
now = time.time()


def audit(by, via):
    return {'by': by, 'via': via, 'approved_by': None, 'for': None, 'at': now}


def card(k, task, title, kind, status, phase, party, requester=''):
    return {
        'id': k, 'title': title, 'kind': kind, 'requester': requester, 'status': status, 'waiting': '',
        'outcome': phase if status == 'done' else '', 'started': task['start'], 'ended': task.get('ended', ''),
        'thread': task['thread'], 'slack': f'https://simlab.slack.com/archives/{task["channel"]}/p'
        + task['thread_ts'].replace('.', ''), 'source': '', 'resumes_at': '', 'started_by': requester,
        'via': task['audit']['via'], 'approved_by': '', 'party': party, 'phase': phase,
        'case_link': '', 'project': ROUTE['project'], 'route_by': ROUTE['by'], 'route_why': ROUTE['why'],
        'summary': '', 'copied': '', 'clearing': '',
    }  # fmt: skip


def line(k, ts, who, kind, text, side='thread'):
    data = {
        'ts': ts, 'who': who, 'kind': kind, 'avatar': '', 'app': 'slack', 'where': '#tech', 'text': text, 'files': [],
        'state': 'said', 'link': '', 'side': side, 'markup': 'markdown',
    }  # fmt: skip
    return {'id': f'{k}|{ts}', 'task': k, 'at': float(ts), 'data': data}


def box(name):
    path = os.path.join(FILES, 'outbox', name)
    os.makedirs(path, exist_ok=True)
    return path


with ledger.muted():
    # A: the owner's own task, answered and done.
    ka, tsa = f'{TECH}:1796200000.000100', '1796200000.000100'
    a = new_task(TECH, tsa, 'sim-thread-a', 'Fix the login redirect', f'{TECH}-1796200000000100', tsa, None, ROUTE,
                 audit=audit('', 'in #tech'), party=machine.party_of(None, None, OWNER))  # fmt: skip
    box(a['outbox'])
    machine.begin_turn(a, 'owner', 'thread')
    ledger.add(a, 'in', by=OWNER, text='The login redirect loops on Safari, can you fix it', ts=tsa)
    ledger.add(a, 'final', 'sent', to='thread', text='Fixed: the redirect now keeps the return path. PR #41.')
    machine.end_turn(a, 'answered')
    a['ended'] = '2026-12-01T09:30:00.000Z'

    # B: a colleague's case, answered and done.
    kb, tsb = f'{TECH}:1796200100.000200', '1796200100.000200'
    b = new_task(TECH, tsb, 'sim-thread-b', 'Salah: rotate the staging key', f'{TECH}-1796200100000200', tsb, None,
                 ROUTE, audit=audit(SALAH, 'in #tech'), party=machine.party_of(SALAH, None, OWNER))  # fmt: skip
    box(b['outbox'])
    machine.open_case(b, 'own', {'ch': DM, 'ts': '1796200102.000400'}, {'ch': DM, 'ts': '1796200101.000300'})
    machine.begin_turn(b, 'colleague', 'thread')
    ledger.add(b, 'in', by=SALAH, text='Can you rotate the staging API key?', ts=tsb)
    ledger.add(b, 'message', 'sent', to='colleague', label='Salah', text='Done: the staging key is rotated.', files=[])
    machine.end_turn(b, 'answered')
    b['ended'] = '2026-12-01T10:05:00.000Z'

    # C: a colleague's case where their message waited for the owner's turn, which ended before Python sent it on.
    kc, tsc = f'{TECH}:1796200200.000500', '1796200200.000500'
    c = new_task(TECH, tsc, 'sim-thread-c', 'Salah: deploy the hotfix', f'{TECH}-1796200200000500', tsc, None, ROUTE,
                 audit=audit(SALAH, 'in #tech'), party=machine.party_of(SALAH, None, OWNER))  # fmt: skip
    box(c['outbox'])
    machine.open_case(c, 'own', {'ch': DM, 'ts': '1796200202.000600'}, {'ch': DM, 'ts': '1796200201.000550'})
    machine.begin_turn(c, 'colleague', 'thread')
    ledger.add(c, 'in', by=SALAH, text='Please deploy the hotfix to staging', ts=tsc)
    machine.end_turn(c, 'answered')
    machine.begin_turn(c, 'owner', 'case')
    c.setdefault('queue', []).append(
        {'by': SALAH, 'text': 'Also check the staging logs before you deploy.', 'files': None, 'ts': '1796200300.000700'}
    )
    machine.end_turn(c, 'answered')

    # D: the owner's task mid-turn: one item recorded but not acted on, and a send.json not taken yet.
    kd, tsd = f'{DM}:1796200400.000800', '1796200400.000800'
    d = new_task(DM, tsd, 'sim-thread-d', 'Ship v2.4.1', f'{DM}-1796200400000800', tsd, None, ROUTE,
                 audit=audit('', 'in a DM'), party=machine.party_of(None, None, OWNER))  # fmt: skip
    machine.begin_turn(d, 'owner', 'thread')
    ledger.add(d, 'in', by=OWNER, text='Ship v2.4.1 to staging', ts=tsd)
    ledger.add(d, 'message', to='thread', label='this thread', text='Deployed v2.4.1 to staging; checks green.',
               files=[])  # fmt: skip
    with open(os.path.join(box(d['outbox']), 'send.json'), 'w') as f:
        json.dump([{'type': 'message', 'to': 'thread', 'text': 'The changelog for v2.4.1: two fixes.'}], f)

# A review queued from #tech that failed to start once (T3 was restarting), in its batch as Python's _join left it.
origin = {'channel': TECH, 'thread_ts': '1796200500.000900', 'trigger_ts': '1796200500.000900', 'via': 'in #tech'}
state['review_queue'] = [{'id': 'acme/web#42', 'repo': 'acme/web', 'number': 42, 'origin': origin}]
state['review_batch'] = {
    'channel': TECH, 'thread': '1796200500.000900', 'card': '1796200501.000950',
    'prs': [{'id': 'acme/web#42', 'url': 'https://github.com/acme/web/pull/42', 'title': 'Cache the session lookup',
             'state': 'queued', 'asked': {'channel': TECH, 'ts': '1796200500.000900'}, 'tries': 1,
             'retry_at': now + 60}],
}  # fmt: skip
save()

# The hub's rows of the finished tasks: their cards, their case thread, their ledgers, their events.
COMP.tasks([card(ka, a, a['title'], 'task', 'done', 'answered', 'owner'),
            card(kb, b, b['title'], 'task', 'done', 'answered', 'colleague', 'Salah')])  # fmt: skip
COMP.lines([line(kb, tsb, 'Salah', 'person', 'Can you rotate the staging API key?'),
            line(kb, '1796200150.000250', 'Leafy', 'companion', 'Done: the staging key is rotated.')])  # fmt: skip
COMP.items(ledger.rows(a) + ledger.rows(b) + ledger.rows(c) + ledger.rows(d))
COMP.event('started', a['title'], task=ka, detail='in #tech')
COMP.event('sent', 'Message to Salah', task=kb, to='Salah', detail='Done: the staging key is rotated.')

# Telegram's rows (telegram._flush) and WhatsApp's (whatsapp._flush), as their transports keep them.
TG, WA = '123456789', '966500000001@s.whatsapp.net'
COMP.store_put({
    'tg:meta': {'offset': 734001234, 'kinds': {}, 'origin': {}, 'heads': {}, 'kept': [], 'cbs': ['cb-sim-1'],
                'chats': {TG: {'id': TG, 'name': 'Owner', 'type': 'private', 'username': 'simowner', 'forum': False,
                               'member': True, 'trusted': True}}},
    'tg:people': {TG: {'id': TG, 'name': 'Owner', 'username': 'simowner', 'bot': False, 'dm': TG, 'groups': []}},
    'tg:values': {'b1': ['decide', 'yes']},
    f'tg:log:{TG}:': [{'id': '501', 'ts': '1796200600.000001', 'user': TG, 'name': 'Owner', 'me': False,
                       'text': 'status?', 'at': 1796200600.0, 'files': []}],
    f'tg:idx:{TG}': {'501': 0},
    'wa:meta': {'owner': WA, 'owner_lid': '123456789012345@lid', 'calls': {WA: now - 600}, 'guests': {}, 'last': now,
                'hold': {}, 'timelock': {}, 'names': {WA: 'Owner'}, 'heard': now - 600, 'commands': {}},
    'wa:sent': ['3EB0SIMSENT0001'],
    'wa:seen': ['3EB0SIMSEEN0001'],
    f'wa:log:{WA}': [{'ts': '1796200700.000001', 'id': '3EB0SIMSEEN0001', 'thread': '', 'user': WA, 'name': 'Owner',
                      'me': False, 'text': '/leafy what is on my plate', 'at': 1796200700.0, 'files': [],
                      'mentioned': True}],
})  # fmt: skip

SHAPE.validate_python(_load())  # what the Python companion would load on its next start
print('seeded', sorted(state['tasks']))
PY

# Two asks the hub left for the bot (the Python hub's _drop: root, 0644, indent 1): a task and a pulls refresh.
asks=$DATA/companions/$NAME/asks
ask() {  # ask <what> <json>
  local path
  path=$asks/$(date +%s%N)-$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n').json
  jq --indent 1 . <<<"$2" >"$path.tmp"
  mv "$path.tmp" "$path"
  chmod 0644 "$path"
  printf '%s\t%s\n' "$(basename "$path" .json)" "$1" >>"$REC/asks"
}
: >"$REC/asks"
ask task "{\"text\": \"Summarise yesterday's incidents for the team\", \"channel\": \"\", \"review\": true, \"at\": $(date +%s.%N)}"
ask pulls "{\"type\": \"pulls\", \"at\": $(date +%s.%N)}"

# What verify-companion.sh compares: the secrets and session file (bytes, mode, owner), the transports' rows.
for f in "$SECRETS"/* "$SESSION/sim-device-session.bin"; do
  printf '%s\t%s\t%s\n' "$f" "$(stat -c '%a %u:%g' "$f")" "$(sha256sum "$f" | cut -c1-64)"
done >"$REC/files.tsv"
stat -c '%a %u:%g' "$SESSION" >"$REC/session-dir"
find "$SESSION" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort >"$REC/session-ls"
db=$DATA/companions/$NAME/companion.db
sqlite3 -batch -noheader "$db" "select key from store where key like 'tg:%' or key like 'wa:%' order by key" |
  while IFS= read -r k; do
    printf '%s\t%s\n' "$k" "$(sqlite3 -batch -noheader "$db" "select value from store where key = '$k'" | jq -cS .)"
  done >"$REC/transport-rows.tsv"
cp "$files/$NAME/outbox/D0SIMOWNER1-1796200400000800/send.json" "$REC/send.json"
[ "$(docker inspect -f '{{.State.Running}}' "$comp")" = false ] || { echo "the companion is running again" >&2; exit 1; }
echo "seeded $NAME: $(sqlite3 "$db" 'select count(*) from store') store rows, $(wc -l <"$REC/asks") asks"
