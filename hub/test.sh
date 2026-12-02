#!/bin/bash
# Check, build and click through the hub, all in pinned containers (only Docker is needed on the machine).
# Usage: hub/test.sh <command>
#   check            backend: ruff, mypy, unit tests; web app: types, lint, format, unit tests, production build
#                    (FIX=1: autofix first)
#   build [tag]      build agentlab/hub:<tag> (default: test); check it first with `check`
#   instance start|stop   a throwaway hub on 127.0.0.1:7189 over the example data (tests/fixtures.py), with fake
#                    agents, sign-in off (auth.mode "none" + HUB_ALLOW_NONE) and no phone pushes
#                    (HUBS=<n>: n of them, on 7189 and up; SLOT=<k>: a separate set, on 7189+100k)
#   e2e [url,...]    Playwright click-through, a worker per hub (default: the throwaway hubs; SHOTS=<dir> saves screenshots)
#   browser          build, start throwaway hubs in a free slot, e2e, stop them (when `check` already ran, e.g. in
#                    scripts/check.sh); runs side by side with others (HUBS=<n>, default 6)
#   all              check, then browser
set -uo pipefail
HUB=$(cd "$(dirname "$0")" && pwd)
TAG=agentlab/hub
SLOT=${SLOT:-0}
TEST_PORT=$((7189 + 100 * SLOT))   # hub i answers on TEST_PORT+i, its fake agents on TEST_PORT+50+i
NAME=agentlab-hub-test-${SLOT}
DATA=/tmp/agentlab-hub-test-${SLOT}
PY=$(sed -n 's/^FROM \(python:[^ ]*\).*/\1/p' "${HUB}/Dockerfile")      # the Python and Bun the image ships
BUN=$(sed -n 's/^FROM \(oven\/bun:[^ ]*\).*/\1/p' "${HUB}/Dockerfile")
BUN_GLIBC=${BUN%-alpine}         # the same Bun for the Playwright image (glibc, not musl)
PLAYWRIGHT=mcr.microsoft.com/playwright:v1.64.1-noble

die() { echo "error: $*" >&2; exit 1; }

cmd_check() {
  # the backend's tools (../requirements-dev.txt) live in a virtualenv volume named after exactly what it installs:
  # installed once, reused. The copies (../scripts/archcheck.py) are checked first: the tests run the shipped code.
  local key
  key=$( { echo "${PY}"; cat "${HUB}/../requirements-dev.txt" "${HUB}/requirements.txt"; } | sha256sum | cut -c1-12)
  docker run --label agentlab.check=1 --rm -e FIX="${FIX:-}" -e MYPY_CACHE_DIR=/env/mypy-cache -e RUFF_CACHE_DIR=/env/ruff-cache \
    -v "agentlab-check-hub-${key}:/env" -v "${HUB}/..:/repo:ro" -v "${HUB}:/repo/hub" -w /repo/hub "${PY}" sh -c "
    set -eo pipefail
    [ -f /env/ready ] || { python -m venv /env/venv && /env/venv/bin/pip install --quiet --disable-pip-version-check \
      --only-binary=:all: -r ../requirements-dev.txt -r requirements.txt >/dev/null && touch /env/ready; }
    export PATH=/env/venv/bin:\$PATH
    python3 ../scripts/archcheck.py copies
    if [ -n \"\$FIX\" ]; then ruff check --fix -q . ; ruff format -q . ; fi
    ruff check --output-format concise . && ruff format --check -q . && echo 'backend: ruff ok'
    mypy
    PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -q -s tests" || return 1
  # Bun installs (always from the frozen bun.lock: FIX fixes code, never moves dependencies) and runs every tool.
  docker run --label agentlab.check=1 --rm -e FIX="${FIX:-}" -v "${HUB}/web:/web" -v agentlab-hub-web-modules:/web/node_modules -w /web "${BUN}" sh -c '
    set -eo pipefail
    bun install --frozen-lockfile --silent
    if [ -n "$FIX" ]; then ./node_modules/.bin/oxlint --type-aware --fix >/dev/null || true; bun fmt --no-script >/dev/null; fi
    bun run verify
    bun --bun vitest run --reporter=dot
    bun --bun vite build --logLevel warn
    rm -rf dist
    echo "web app: types, lint, format, tests, build ok"'
  local rc=$?
  rmdir "${HUB}/web/node_modules" 2>/dev/null || true   # the empty mount point Docker leaves for the volume
  return "${rc}"
}

# shellcheck disable=SC2120  # the tag is optional: `all` builds the default one
cmd_build() {
  docker build -q -t "${TAG}:${1:-test}" "${HUB}" >/dev/null || return 1
  docker images "${TAG}:${1:-test}" --format '{{.Repository}}:{{.Tag}} {{.Size}}'
}

cmd_instance() {
  local image=${IMAGE:-${TAG}:test} i
  case "${1:-}" in
    start)
      cmd_instance stop >/dev/null
      # the example databases are built with the hub's own models, so in its image; then a copy per hub
      docker run --label agentlab.check=1 --rm -v "${HUB}/..:/repo:ro" -v "${DATA%/*}:${DATA%/*}" "${image}" sh -c \
        "python3 /repo/hub/tests/fixtures.py ${DATA}/0 && for i in \$(seq 1 $((${HUBS:-1} - 1))); do cp -a ${DATA}/0 ${DATA}/\$i; done" || return 1
      # each hub with its own fake agents (Accounts app, logs, Docket), in one container
      for i in $(seq 0 $((${HUBS:-1} - 1))); do
        docker run --label agentlab.check=1 -d --name "${NAME}-${i}" --network host -e HUB_PORT=$((TEST_PORT + i)) -e HUB_ALLOW_NONE=1 \
          -e HUB_CONFIG=/data/cluster.json -e HUB_AGENT_URL="http://127.0.0.1:$((TEST_PORT + 50 + i))/{id}" \
          -e WATCH_DIR=/data/watch -e RENDERED_DIR=/data/rendered -e COMPANIONS_DIR=/data/companions \
          -e SECRETS_DIR=/data/secrets -e NOTIFY_DATA=/data/data -e AGENTS_DIR=/data/agents -e NOTIFY_T3='/data/agents/{id}/home/.t3/userdata' \
          -v "${HUB}/tests:/tests:ro" -v "${DATA}/${i}:/data" "${image}" \
          sh -c "python3 /tests/fake_agent.py $((TEST_PORT + 50 + i)) /data/watch & exec python3 -I /app/hub.py" >/dev/null &
      done
      wait
      for i in $(seq 0 $((${HUBS:-1} - 1))); do
        local up=''
        for _ in $(seq 60); do
          curl -sf --max-time 2 -o /dev/null "http://127.0.0.1:$((TEST_PORT + i))/health" && { up=1; break; }
          [ "$(docker inspect -f '{{.State.Running}}' "${NAME}-${i}" 2>/dev/null)" = true ] || break   # it exited
          sleep 0.5
        done
        if [ -z "${up}" ]; then
          echo "error: throwaway hub ${i} is not answering; its last log lines:" >&2
          docker logs --tail 30 "${NAME}-${i}" >&2
          return 1
        fi
      done
      echo "throwaway hubs on http://127.0.0.1:${TEST_PORT} to $((TEST_PORT + ${HUBS:-1} - 1))" ;;
    stop)
      # every hub of this slot, however many the last start made
      docker ps -aq --filter "name=^${NAME}-" | xargs -r docker rm -f >/dev/null 2>&1
      docker run --label agentlab.check=1 --rm -v "${DATA%/*}:${DATA%/*}" "${PY}" rm -rf "${DATA}"   # the containers wrote it as root
      echo stopped ;;
    *) die "usage: test.sh instance start|stop" ;;
  esac
}

# shellcheck disable=SC2120  # the URL is optional: `all` tests the throwaway hub
cmd_e2e() {
  local base=${1:-} rc i
  [ -n "${base}" ] || for i in $(seq 0 $((${HUBS:-1} - 1))); do base+=${base:+,}http://127.0.0.1:$((TEST_PORT + i)); done
  # Playwright needs its own image (browsers and their libraries) and runs on Node; Bun installs its packages
  # once per Bun version, and never over a copy another run is executing
  local bin=agentlab-hub-bun-${BUN_GLIBC##*:}
  docker run --label agentlab.check=1 --rm -v "${bin}:/out" "${BUN_GLIBC}" \
    sh -c '[ -x /out/bun ] || { cp /usr/local/bin/bun /out/bun.$$ && mv /out/bun.$$ /out/bun; }'
  docker run --label agentlab.check=1 --rm --network host --ipc host -e BASE_URL="${base}" -e SHOTS="${SHOTS:+/shots}" \
    -v "${bin}:/opt/bun:ro" -v "${HUB}/web/e2e:/e2e" -v agentlab-hub-e2e-modules:/e2e/node_modules \
    ${SHOTS:+-v "${SHOTS}:/shots"} -w /e2e "${PLAYWRIGHT}" \
    sh -c '/opt/bun/bun install --frozen-lockfile --silent && /opt/bun/bun x playwright test "$@"' _ "${@:2}"
  rc=$?
  rmdir "${HUB}/web/e2e/node_modules" 2>/dev/null || true
  return "${rc}"
}

cmd_browser() {
  local rc
  # the image by its ID and a slot of its own (claimed by a container name, which Docker hands out once), so runs
  # side by side never share a tag, a port or data
  IMAGE=$(docker build -q "${HUB}") || die "build failed"
  local claimed='' listening
  HUBS=${HUBS:-6}
  listening=$(ss -Hltn | awk '{print $4}' | sed 's/.*://')
  for SLOT in $(seq 1 30); do
    # a slot whose ports something else listens on is skipped
    seq $((7189 + 100 * SLOT)) $((7239 + 100 * SLOT + HUBS - 1)) | grep -qxF "${listening}" && continue
    docker create --label agentlab.check=1 --name "agentlab-hub-test-${SLOT}" "${PY}" true >/dev/null 2>&1 && { claimed=1; break; }
  done
  [ -n "${claimed}" ] || die "no free slot: docker ps -a --filter label=agentlab.check=1"
  TEST_PORT=$((7189 + 100 * SLOT)) NAME=agentlab-hub-test-${SLOT} DATA=/tmp/agentlab-hub-test-${SLOT}
  if cmd_instance start; then cmd_e2e "" "$@"; rc=$?; else echo "error: the throwaway hubs did not start" >&2; rc=1; fi
  cmd_instance stop >/dev/null
  docker rm -f "${NAME}" >/dev/null
  return "${rc}"
}

cmd_all() {
  cmd_check || die "check failed"
  cmd_browser "$@"
}

cmd=${1:-}; shift || true
cmd=cmd_${cmd//-/_}
declare -F "${cmd}" >/dev/null || { sed -n '3,13p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
"${cmd}" "$@"
