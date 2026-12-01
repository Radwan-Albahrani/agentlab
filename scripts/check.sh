#!/bin/bash
# Lint and test every part of the repo in pinned containers, so only Docker is needed and every machine (and CI)
# checks with the same tools. Usage: scripts/check.sh [part ...]   parts: lint cli host gate companion image shell hub
# FIX=1 lets ruff fix and format first. The hub's own script also builds its web app (hub/test.sh check).
# Parts run side by side (lint first: with FIX it rewrites files); each prints its output when done, in order.
set -uo pipefail
REPO=$(cd "$(dirname "$0")/.." && pwd)
PY=python:3.12.8  # the full image: git and gcc are in it, so no part installs system packages
RUFF=ruff==0.15.22
MYPY=mypy==2.4.1
SHELLCHECK=koalaman/shellcheck-alpine:v0.10.0

py() {  # py <name> <pip deps> <commands>: run in the Python image with the repo at /repo (writable only with FIX)
  # A part's tools live in a virtualenv volume named after exactly what it installs (and the requirement files it
  # names): installed once, reused until those change. mypy keeps its cache there too.
  local mode=ro deps=$2 key f
  [ -n "${FIX:-}" ] && [ "$1" = lint ] && mode=rw
  key=$( { echo "$PY $deps"; for f in $deps; do [ -f "$REPO/$f" ] && cat "$REPO/$f"; done; } | sha256sum | cut -c1-12)
  docker run --rm -e PYTHONDONTWRITEBYTECODE=1 -e PIP_DISABLE_PIP_VERSION_CHECK=1 -e PIP_ROOT_USER_ACTION=ignore \
    -e RUFF_CACHE_DIR=/env/ruff-cache -e MYPY_CACHE_DIR=/env/mypy-cache \
    -v "agentlab-check-$1-$key:/env" -v "$REPO:/repo:$mode" -w /repo "$PY" bash -c "set -eo pipefail
      [ -f /env/ready ] || { python -m venv /env/venv && /env/venv/bin/pip install -q $deps && touch /env/ready; }
      export PATH=/env/venv/bin:\$PATH
      $3"
}

part_lint() {  # per part: each folder is its own import root (first-party modules differ)
  local fix=''
  [ -n "${FIX:-}" ] && fix='ruff check --fix -q . ; ruff format -q . ;'
  py lint "$RUFF" "
    for d in cli host gate companion image hub; do
      (cd \$d && $fix ruff check --output-format concise . && ruff format --check -q .) || exit 1
    done
    echo 'ruff ok'" || return 1
  copies
}
copies() {  # code each image needs, kept as exact copies of one source (each image builds from its own folder)
  local ok=0 pair
  for pair in image/t3schema.py:companion/t3schema.py image/t3schema.py:hub/notify/t3schema.py \
    companion/tables.py:hub/store/companion_tables.py companion/bot/limits.py:image/limits.py \
    companion/bot/limits.py:hub/notify/limits.py; do
    cmp -s "$REPO/${pair%%:*}" "$REPO/${pair##*:}" || { echo "${pair##*:} differs from ${pair%%:*}: copy it over"; ok=1; }
  done
  return $ok
}
part_cli() {  # git (in the image) for the companion template tests, which work on real repos; SQLAlchemy builds test dbs
  py cli "SQLAlchemy==2.1.9 $MYPY" '
    (cd cli && mypy)  # every function typed (cli/mypy.ini)
    cd cli && python -m unittest discover -s tests 2>&1 | tail -3'
}
part_host() {  # git (in the image) for the janitor's worktree tests
  py host "$MYPY" '
    cd host && mypy && mypy --scripts-are-modules bin/agentlab-mount-storage
    python -m unittest discover -s tests 2>&1 | tail -3'
}
part_gate() { py gate '-r gate/requirements.txt' 'cd gate && python -m unittest discover -s tests -t . 2>&1 | tail -3'; }
part_companion() {  # mypy first: every function in the bot is typed (companion/mypy.ini)
  py companion '-r companion/tests/requirements.txt' '
    cd companion && mypy
    python -m pytest -q -p no:cacheprovider tests 2>&1 | tail -3
    # the apps (COMPANION_APPS) are fixed at import: Telegram alone, and Slack with Telegram, each run in their own pytest
    COMPANION_APPS=telegram python -m pytest -q -p no:cacheprovider tests_telegram 2>&1 | tail -3
    COMPANION_APPS=slack,telegram python -m pytest -q -p no:cacheprovider tests_apps 2>&1 | tail -3'
}
part_image() {  # gcc (in the image) for the emulator's non-dumpable preload; git for cloned worktrees; mypy for T3 readers
  py image "pytest==8.3.4 SQLAlchemy==2.1.9 $MYPY" '
    (cd image && mypy && mypy agent-t3)
    python -m pytest -q -p no:cacheprovider image/tests 2>&1 | tail -3'
}
part_shell() {
  docker run --rm -v "$REPO:/repo:ro" -w /repo "$SHELLCHECK" sh -c \
    'shellcheck -x -P SCRIPTDIR host/install/*.sh scripts/check.sh hub/test.sh image/build.sh image/entrypoint.sh image/tools.sh image/adb \
       image/agent-terminal image/agent-dockerd image/agent-dockerd-root image/android-emulator image/browser-idle-reaper image/chrome-on-demand image/agent-teamclaude image/throttle/shim \
       image/agent-worktree-remove image/agent-git \
     && echo "shellcheck ok"'
}
part_hub() { "$REPO/hub/test.sh" check; }

parts=("$@")
[ ${#parts[@]} -eq 0 ] && parts=(lint cli host gate companion image shell hub)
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
