#!/bin/bash
# The parity cases: the same requests and commands against the Python and the TypeScript build of each part, in one
# container that has both (the Python the gate and hub images run, the Bun every TS target runs) and a Valkey of its
# own. Usage: apps/parity/check.sh [bun test arguments, e.g. -t gate]
set -uo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
PY_IMAGE=$(sed -n 's/^FROM \(python:[0-9.]*\).*/\1/p' "$REPO/gate/Dockerfile" | head -1)  # full variant: git is in it
BUN_IMAGE=oven/bun:$(cat "$REPO/.bun-version")
VALKEY_IMAGE=$(sed -n "s/^export const VALKEY_IMAGE = '\(.*\)';$/\1/p" "$REPO/packages/queue/src/server.ts")
DEPS="gate/requirements.txt hub/requirements.txt"  # the gate's JWT checks; the hub's and the agent's SQLAlchemy

# Python's packages and the Bun binary live in a volume named after exactly what they are: made once, then reused.
# shellcheck disable=SC2086  # DEPS is a list of paths
key=$( { echo "$PY_IMAGE $BUN_IMAGE"; (cd "$REPO" && cat $DEPS); } | sha256sum | cut -c1-12)
env="agentlab-check-parity-$key"
docker run --label agentlab.check=1 --rm -v "$env:/env" "$BUN_IMAGE" sh -c '[ -x /env/bun ] || cp /usr/local/bin/bun /env/bun'

run="agentlab-check-parity-$$-$RANDOM"
docker volume create "$run" >/dev/null
docker run -d --rm --name "$run" --label agentlab.check=1 --network none -v "$run:/data" "$VALKEY_IMAGE" \
  valkey-server --port 0 --unixsocket /data/valkey.sock --unixsocketperm 777 --save '' --appendonly no >/dev/null
# the workspace is copied in (bun install writes node_modules next to it); the Python parts run from the read-only repo
docker run --label agentlab.check=1 --rm -v "$REPO:/repo:ro" -v "$env:/env" -v "$run:/queue" \
  -v agentlab-check-ts-cache:/cache -e BUN_INSTALL_CACHE_DIR=/cache -e AGENTLAB_TEST_QUEUE=/queue/valkey.sock \
  -e AGENTLAB_PARITY=1 -e AGENTLAB_PARITY_REPO=/repo -e PYTHONDONTWRITEBYTECODE=1 -e PIP_DISABLE_PIP_VERSION_CHECK=1 \
  -e PIP_ROOT_USER_ACTION=ignore -e DEPS="$DEPS" "$PY_IMAGE" bash -c '
    set -eo pipefail
    if [ ! -f /env/ready ]; then
      python -m venv /env/venv
      for f in $DEPS; do /env/venv/bin/pip install -q -r "/repo/$f"; done
      touch /env/ready
    fi
    export PATH=/env:/env/venv/bin:$PATH
    mkdir /work && cd /repo
    cp -r package.json bun.lock bunfig.toml tsconfig.json .oxlintrc.json .bun-version packages apps scripts /work/
    cd /work && bun install --frozen-lockfile >/dev/null
    for _ in $(seq 50); do [ -S /queue/valkey.sock ] && break; sleep 0.1; done
    bun check -p apps/parity
    echo "parity types ok"
    bun test apps/parity "$@" 2>&1' _ "$@"
rc=$?
docker rm -f "$run" >/dev/null 2>&1
docker volume rm "$run" >/dev/null 2>&1
exit $rc
