#!/bin/bash
# Check, build and click through the hub, all in pinned containers (only Docker is needed on the machine).
# Usage: hub/test.sh <command>
#   check            backend: ruff, mypy, unit tests; web app: types, lint, format, unit tests, production build
#                    (FIX=1: autofix first)
#   build [tag]      build agentlab/hub:<tag> (default: test); check it first with `check`
#   instance start|stop   a throwaway hub on 127.0.0.1:7189 over the example data (tests/fixtures.py), with fake
#                    agents, sign-in off (auth.mode "none" + HUB_ALLOW_NONE) and no phone pushes
#   e2e [url]        Playwright click-through (default: the throwaway hub; SHOTS=<dir> saves screenshots)
#   browser          build, start the throwaway hub, e2e, stop it (when `check` already ran, e.g. in scripts/check.sh)
#   all              check, then browser
set -uo pipefail
HUB=$(cd "$(dirname "$0")" && pwd)
TAG=agentlab/hub
TEST_PORT=7189
AGENTS_PORT=7188
DATA=/tmp/agentlab-hub-test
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
  case "${1:-}" in
    start)
      cmd_instance stop >/dev/null
      # the example databases are built with the hub's own models, so in its image
      docker run --label agentlab.check=1 --rm -v "${HUB}/..:/repo:ro" -v "${DATA%/*}:${DATA%/*}" "${TAG}:test" python3 /repo/hub/tests/fixtures.py "${DATA}"
      docker run --label agentlab.check=1 -d --name agentlab-hub-agents --network host -v "${HUB}/tests:/tests:ro" -v "${DATA}:/data" "${PY}" \
        python3 /tests/fake_agent.py "${AGENTS_PORT}" /data/watch >/dev/null
      docker run --label agentlab.check=1 -d --name agentlab-hub-test --network host -e HUB_PORT=${TEST_PORT} -e HUB_ALLOW_NONE=1 \
        -e HUB_CONFIG=/data/cluster.json -e HUB_AGENT_URL="http://127.0.0.1:${AGENTS_PORT}/{id}" \
        -e WATCH_DIR=/data/watch -e RENDERED_DIR=/data/rendered -e COMPANIONS_DIR=/data/companions \
        -e SECRETS_DIR=/data/secrets -e NOTIFY_DATA=/data/data -e AGENTS_DIR=/data/agents -e NOTIFY_T3='/data/agents/{id}/home/.t3/userdata' \
        -v "${DATA}:/data" "${TAG}:test" >/dev/null || return 1
      local up=''
      for _ in $(seq 20); do
        curl -sf --max-time 2 -o /dev/null "http://127.0.0.1:${TEST_PORT}/health" && { up=1; break; }
        [ "$(docker inspect -f '{{.State.Running}}' agentlab-hub-test 2>/dev/null)" = true ] || break   # it exited
        sleep 0.5
      done
      if [ -z "${up}" ]; then
        echo "error: the throwaway hub is not answering; its last log lines:" >&2
        docker logs --tail 30 agentlab-hub-test >&2
        return 1
      fi
      echo "throwaway hub on http://127.0.0.1:${TEST_PORT}" ;;
    stop)
      docker rm -f agentlab-hub-test agentlab-hub-agents >/dev/null 2>&1
      docker run --label agentlab.check=1 --rm -v "${DATA%/*}:${DATA%/*}" "${PY}" rm -rf "${DATA}"   # the containers wrote it as root
      echo stopped ;;
    *) die "usage: test.sh instance start|stop" ;;
  esac
}

# shellcheck disable=SC2120  # the URL is optional: `all` tests the throwaway hub
cmd_e2e() {
  local base=${1:-http://127.0.0.1:${TEST_PORT}} rc
  # Playwright needs its own image (browsers and their libraries) and runs on Node; Bun installs its packages
  docker run --label agentlab.check=1 --rm -v agentlab-hub-bun-bin:/out "${BUN_GLIBC}" cp /usr/local/bin/bun /out/bun
  docker run --label agentlab.check=1 --rm --network host --ipc host -e BASE_URL="${base}" -e SHOTS="${SHOTS:+/shots}" \
    -v agentlab-hub-bun-bin:/opt/bun:ro -v "${HUB}/web/e2e:/e2e" -v agentlab-hub-e2e-modules:/e2e/node_modules \
    ${SHOTS:+-v "${SHOTS}:/shots"} -w /e2e "${PLAYWRIGHT}" \
    sh -c '/opt/bun/bun install --frozen-lockfile --silent && /opt/bun/bun x playwright test "$@"' _ "${@:2}"
  rc=$?
  rmdir "${HUB}/web/e2e/node_modules" 2>/dev/null || true
  return "${rc}"
}

cmd_browser() {
  local rc
  cmd_build || die "build failed"
  cmd_instance start || die "the throwaway hub did not start"
  cmd_e2e; rc=$?
  cmd_instance stop >/dev/null
  return "${rc}"
}

cmd_all() {
  cmd_check || die "check failed"
  cmd_browser
}

cmd=${1:-}; shift || true
cmd=cmd_${cmd//-/_}
declare -F "${cmd}" >/dev/null || { sed -n '3,11p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
"${cmd}" "$@"
