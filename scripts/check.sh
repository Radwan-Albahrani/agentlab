#!/bin/bash
# Lint and test every part of the repo in pinned containers, so only Docker is needed and every machine (and CI)
# checks with the same tools. Usage: scripts/check.sh [part ...]   parts: lint cli host gate companion image shell hub ts
# FIX=1 lets ruff fix and format first, copies each source over its copy (scripts/archcheck.py) and formats the
# TypeScript workspace. The hub's own script also builds its web app (hub/test.sh check).
# Parts run side by side (lint first: with FIX it rewrites files); each prints its output when done, in order.
set -uo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
HOST_PY=python:3.12.8  # agentctl and the host programs run on the host's own python3 (Ubuntu 24.04), not in an image
AGENT_PY=python:3.11.18-bookworm  # the agent image's Debian bookworm python3 is 3.11 (it has no venv module to test in)
SHELLCHECK=koalaman/shellcheck-alpine:v0.10.0
BUN_IMAGE=oven/bun:$(cat "$REPO/.bun-version")  # the floor every target runs; the dependency job moves it
VALKEY_IMAGE=$(sed -n "s/^export const VALKEY_IMAGE = '\(.*\)';$/\1/p" "$REPO/packages/queue/src/server.ts")

img() {  # img <dir>: the Python image <dir>/Dockerfile runs, as its full variant (git and gcc are in it)
  sed -n 's/^FROM \(python:[0-9.]*\).*/\1/p' "$REPO/$1/Dockerfile" | head -1
}

py() {  # py <name> <image> <pip deps> <commands>: run with the repo at /repo (writable only for lint with FIX)
  # A part's tools live in a virtualenv volume named after exactly what it installs (requirements-dev.txt and the
  # requirement files it names): installed once, reused until those change. mypy keeps its cache there too.
  # The copies are checked first: every part tests the code its image ships.
  local mode=ro fix='' deps="-r requirements-dev.txt $3" key f
  [ -n "${FIX:-}" ] && [ "$1" = lint ] && mode=rw fix=--fix
  key=$( { echo "$2 $deps"; for f in $deps; do [ -f "$REPO/$f" ] && cat "$REPO/$f"; done; } | sha256sum | cut -c1-12)
  docker run --label agentlab.check=1 --rm -e PYTHONDONTWRITEBYTECODE=1 -e PIP_DISABLE_PIP_VERSION_CHECK=1 -e PIP_ROOT_USER_ACTION=ignore \
    -e RUFF_CACHE_DIR=/env/ruff-cache -e MYPY_CACHE_DIR=/env/mypy-cache \
    -v "agentlab-check-$1-$key:/env" -v "$REPO:/repo:$mode" -w /repo "$2" bash -c "set -eo pipefail
      [ -f /env/ready ] || { python -m venv /env/venv && /env/venv/bin/pip install -q $deps && touch /env/ready; }
      export PATH=/env/venv/bin:\$PATH
      python scripts/archcheck.py copies $fix
      $4"
}

part_lint() {  # per part: each folder is its own import root (first-party modules differ); then the scripts without .py
  # On the newest Python the images run: archcheck parses every part's syntax.
  local fix=''
  # shellcheck disable=SC2016  # $files expands in the container
  [ -n "${FIX:-}" ] && fix='ruff check --fix -q $files; ruff format -q $files;'
  if [ -n "${FIX:-}" ]; then  # Bun's own formatter needs no installed packages
    docker run --label agentlab.check=1 --rm -v "$REPO:/repo" -w /repo "$BUN_IMAGE" bun run format >/dev/null || return 1
  fi
  py lint "$(img hub)" '' "
    for d in cli host gate companion image hub scripts; do
      (cd \$d && files=. && $fix ruff check --output-format concise . && ruff format --check -q .) || exit 1
    done
    files=\$(python scripts/archcheck.py scripts)
    $fix ruff check --output-format concise \$files && ruff format --check -q \$files
    echo 'ruff ok'
    python scripts/archcheck.py
    python -m unittest discover -q -s scripts"
}
part_cli() {  # git (in the image) for the companion template tests, which work on real repos; SQLAlchemy builds test dbs
  py cli "$HOST_PY" '' '
    (cd cli && mypy)  # every function typed (cli/mypy.ini)
    cd cli && python -m unittest discover -q -s tests'
}
part_host() {  # git (in the image) for the janitor's worktree tests
  py host "$HOST_PY" '' '
    cd host && mypy && mypy --scripts-are-modules bin/agentlab-mount-storage
    python -m unittest discover -q -s tests'
}
part_gate() {  # mypy first: every function in the gate is typed (gate/mypy.ini)
  py gate "$(img gate)" '-r gate/requirements.txt' '
    cd gate && mypy
    python -m unittest discover -q -s tests -t .'
}
part_companion() {  # mypy first: every function in the bot is typed (companion/mypy.ini)
  py companion "$(img companion)" '-r companion/requirements.txt' '
    cd companion && mypy
    python -m pytest -q -rfE -p no:cacheprovider tests
    # the apps (COMPANION_APPS) are fixed at import: Telegram alone, WhatsApp alone, and all three, each its own pytest
    COMPANION_APPS=telegram python -m pytest -q -rfE -p no:cacheprovider tests_telegram
    COMPANION_APPS=whatsapp python -m pytest -q -rfE -p no:cacheprovider tests_whatsapp
    COMPANION_APPS=slack,telegram,whatsapp python -m pytest -q -rfE -p no:cacheprovider tests_apps'
}
part_image() {  # gcc (in the image) for the emulator's non-dumpable preload; git for cloned worktrees; mypy for T3 readers
  py image "$AGENT_PY" '' '
    (cd image && mypy && mypy agent-t3)
    python -m pytest -q -rfE -p no:cacheprovider image/tests'
}
shell_scripts() {  # every shell script: a sh or bash shebang, or a `# shellcheck shell=` line (files that are sourced)
  local f
  (cd "$REPO" && find . \( -name .git -o -name node_modules -o -path ./hub/web \) -prune -o -type f -print) |
    sort | while read -r f; do
      { head -n1 "$REPO/$f" | grep -qE '^#!.*[/ ](ba)?sh( |$)' || grep -q '^# shellcheck shell=' "$REPO/$f"; } &&
        echo "${f#./}"
    done
}
part_shell() {
  local files
  mapfile -t files < <(shell_scripts)
  docker run --label agentlab.check=1 --rm -v "$REPO:/repo:ro" -w /repo "$SHELLCHECK" sh -c \
    'shellcheck -x -P SCRIPTDIR "$@" && echo "shellcheck ok ($# scripts)"' _ "${files[@]}"
}
part_hub() { "$REPO/hub/test.sh" check; }
part_ts() {  # the TypeScript workspace: types, lint, format, tests, boundaries; queue tests on a real Valkey of its own
  local run="agentlab-check-ts-$$-$RANDOM" rc
  docker volume create "$run" >/dev/null
  docker run -d --rm --name "$run" --label agentlab.check=1 --network none -v "$run:/data" "$VALKEY_IMAGE" \
    valkey-server --port 0 --unixsocket /data/valkey.sock --unixsocketperm 777 --save '' --appendonly no >/dev/null
  # the workspace is copied in (without the Python parts): bun install writes node_modules next to it
  docker run --label agentlab.check=1 --rm -v "$REPO:/repo:ro" -v "$run:/queue" -v agentlab-check-ts-cache:/cache \
    -e BUN_INSTALL_CACHE_DIR=/cache -e AGENTLAB_TEST_QUEUE=/queue/valkey.sock "$BUN_IMAGE" bash -c '
      set -eo pipefail
      mkdir /work && cd /repo
      cp -r package.json bun.lock bunfig.toml tsconfig.json .oxlintrc.json .bun-version packages apps scripts /work/
      cd /work && bun install --frozen-lockfile >/dev/null
      for _ in $(seq 50); do [ -S /queue/valkey.sock ] && break; sleep 0.1; done
      bun run typecheck
      echo "types ok"
      bun run lint
      bun run format:check
      echo "format ok"
      bun test packages apps scripts 2>&1
      bun run boundaries'
  rc=$?
  docker rm -f "$run" >/dev/null 2>&1
  docker volume rm "$run" >/dev/null 2>&1
  return $rc
}

parts=("$@")
[ ${#parts[@]} -eq 0 ] && parts=(lint cli host gate companion image shell hub ts)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
failed=()
run() { "part_$1" >"$out/$1.log" 2>&1; echo $? >"$out/$1.rc"; }
for p in "${parts[@]}"; do  # lint alone first: with FIX it rewrites what the other parts read
  [ "$p" = lint ] && run lint
done
for p in "${parts[@]}"; do
  [ "$p" != lint ] && run "$p" &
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
