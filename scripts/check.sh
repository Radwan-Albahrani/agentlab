#!/bin/bash
# Check every part of the repo in pinned containers, so only Docker is needed and every machine (and CI) checks with
# the same tools. Usage: scripts/check.sh [part ...]   parts: types tests shell hub browser
#   types    the TypeScript workspace (apps/, packages/, scripts/): types, lint, format, boundaries
#   tests    its tests (TESTS=<folders>: only those), the queue tests on a real Valkey of their own
#   shell    shellcheck over every shell script
#   hub      the hub's web app: types, lint, format, unit tests, production build (hub/test.sh check)
#   browser  the hub's image over the example data, clicked through in Playwright (hub/test.sh browser)
# FIX=1 formats the workspace and lets the web app's linter fix first. CHECK_MEMORY=6g caps the workspace's containers.
# Parts run side by side; each prints its output when done, in order.
set -uo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
SHELLCHECK=koalaman/shellcheck-alpine:v0.10.0
BUN_IMAGE=oven/bun:$(cat "$REPO/.bun-version")  # the floor every target runs; the dependency job moves it
VALKEY_IMAGE=$(sed -n 's/^ *"valkey": *"\([^"]*\)",\{0,1\}$/\1/p' "$REPO/versions.json")
POOL=()  # on an agentlab host the checks' containers share the agents' memory pool (builds run in BuildKit, outside it)
[ -d /sys/fs/cgroup/agentlab.slice ] && POOL=(--cgroup-parent=agentlab.slice)

shell_scripts() {  # every shell script: a sh or bash shebang, or a `# shellcheck shell=` line (files that are sourced)
  local f
  (cd "$REPO" && find . \( -name .git -o -name node_modules -o -path ./hub/web -o -path ./dist \) -prune -o -type f -print) |
    sort | while read -r f; do
      { head -n1 "$REPO/$f" | grep -qE '^#!.*[/ ](ba)?sh( |$)' || grep -q '^# shellcheck shell=' "$REPO/$f"; } &&
        echo "${f#./}"
    done
}
part_shell() {
  local files
  mapfile -t files < <(shell_scripts)
  docker run "${POOL[@]}" --label agentlab.check=1 --rm -v "$REPO:/repo:ro" -w /repo "$SHELLCHECK" sh -c \
    'shellcheck -x -P SCRIPTDIR "$@" && echo "shellcheck ok ($# scripts)"' _ "${files[@]}"
}
part_hub() { "$REPO/hub/test.sh" check; }
part_browser() { "$REPO/hub/test.sh" browser; }

ts_image() {  # the Bun image with what the tests run beside Bun: git (template and worktree tests), gcc (the
  # emulator's non-dumpable preload), python3 (agentctl's launcher as the last Python update runs it), gpg and unzip
  local image="agentlab-check-ts:${BUN_IMAGE##*:}"
  docker build -q -t "$image" - >/dev/null <<DOCKERFILE || return 1
FROM $BUN_IMAGE
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      git gcc libc6-dev python3 gnupg unzip ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*
DOCKERFILE
  echo "$image"
}
in_ts() {  # in_ts [docker args...] -- <commands>: run in a copy of the repo with the workspace installed
  # the copy is needed as bun install writes node_modules next to it; the web app's types come along for the tests
  # that hold them to the contracts (`hub` checks the web app itself)
  local image args=()
  image=$(ts_image) || return 1
  while [ "$1" != -- ]; do args+=("$1"); shift; done
  shift
  if [ -n "${CHECK_MEMORY:-}" ]; then  # a cap, no swap and a small CPU share (the dependency job's checks)
    args+=(--memory "$CHECK_MEMORY" --memory-swap "$CHECK_MEMORY" --cpu-shares 205)
  fi
  docker run "${POOL[@]}" --label agentlab.check=1 --rm -v "$REPO:/repo:ro" -v agentlab-check-ts-cache:/cache \
    -e BUN_INSTALL_CACHE_DIR=/cache "${args[@]}" "$image" bash -c "
      set -eo pipefail
      mkdir /work
      tar -C /repo --exclude=./.git --exclude=node_modules --exclude=./dist -cf - . | tar -C /work -xf -
      cd /work && bun install --frozen-lockfile >/dev/null
      $1"
}
part_types() {
  if [ -n "${FIX:-}" ]; then  # Bun's own formatter needs no installed packages
    docker run "${POOL[@]}" --label agentlab.check=1 --rm -v "$REPO:/repo" -w /repo "$BUN_IMAGE" bun run format \
      >/dev/null || return 1
  fi
  in_ts -- '
    bun run typecheck
    echo "types ok"
    bun run lint
    bun run format:check
    echo "format ok"
    bun run boundaries'
}
part_tests() {
  local run="agentlab-check-tests-$$-$RANDOM" rc
  docker volume create --label agentlab.check=1 "$run" >/dev/null
  docker run "${POOL[@]}" -d --rm --name "$run" --label agentlab.check=1 --network none -v "$run:/data" "$VALKEY_IMAGE" \
    valkey-server --port 0 --unixsocket /data/valkey.sock --unixsocketperm 777 --save '' --appendonly no >/dev/null
  # shellcheck disable=SC2016  # expanded in the container; a test that builds a whole hub takes seconds under load
  # (a setDefaultTimeout in a shared helper only reaches the first file that imports it)
  in_ts -v "$run:/queue" -e AGENTLAB_TEST_QUEUE=/queue/valkey.sock -e TESTS="${TESTS:-packages apps scripts}" -- '
    for _ in $(seq 50); do [ -S /queue/valkey.sock ] && break; sleep 0.1; done
    bun test --timeout 30000 $TESTS 2>&1'
  rc=$?
  docker rm -f "$run" >/dev/null 2>&1
  docker volume rm "$run" >/dev/null 2>&1
  return $rc
}

parts=("$@")
[ ${#parts[@]} -eq 0 ] && parts=(types tests shell hub browser)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
failed=()
run() { "part_$1" >"$out/$1.log" 2>&1; echo $? >"$out/$1.rc"; }
for p in "${parts[@]}"; do  # types alone first: with FIX it rewrites what the other parts read
  [ "$p" = types ] && [ -n "${FIX:-}" ] && run types
done
for p in "${parts[@]}"; do
  { [ "$p" != types ] || [ -z "${FIX:-}" ]; } && run "$p" &
done
wait
for p in "${parts[@]}"; do
  echo "== $p"
  cat "$out/$p.log"
  [ "$(cat "$out/$p.rc")" = 0 ] || failed+=("$p")
done
if [ ${#failed[@]} -gt 0 ]; then
  echo "FAILED: ${failed[*]}"
  exit 1
fi
echo "all checks passed"
