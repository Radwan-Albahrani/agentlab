#!/bin/bash
# The browser job's images and release folder, made once per run so no shard pulls or builds one: the `browser (images)`
# job fetches the base images (cached by their tags) and builds the hub's and Docket's images and the release folder; each
# shard loads them. Every step runs its parts side by side and ends at the first that fails, naming it.
#   browser-images.sh tags                       the Playwright and Bun image tags, as step outputs
#   browser-images.sh fetch <dir>                the base images: loaded from <dir> where cached, else pulled and saved there
#   browser-images.sh build <dir>                the hub's and Docket's images and the release folder, saved to <dir>
#   browser-images.sh load <base> <built> <release>   everything above into this machine's Docker and <release>
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
playwright=$(sed -n 's/^PLAYWRIGHT=\([^ ]*\).*/\1/p' "$REPO/apps/web/test.sh")
bun=oven/bun:$(cat "$REPO/.bun-version")

declare -A running  # pid -> what it does

start() {
  local what=$1
  shift
  (
    s=$SECONDS
    "$@"
    echo "$what: $((SECONDS - s)) s"
  ) &
  running[$!]=$what
}

# waits for every started part; the first to fail ends the step, and the rest are stopped
finish() {
  local pid rc
  while [ "${#running[@]}" -gt 0 ]; do
    rc=0
    wait -n -p pid || rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "error: ${running[$pid]} failed (exit $rc)" >&2
      kill "${!running[@]}" 2>/dev/null || true
      exit 1
    fi
    unset "running[$pid]"
  done
}

save() { zstd -T0 -3 -q -f -o "$1"; }

pull_and_save() { docker pull -q "$1" >/dev/null && docker save "$1" | save "$2"; }

save_built_images() { docker save agentlab/hub:ci agentlab/docket:ci | save "$1"; }

pack() { tar -C "$1" -cf - . | save "$2"; }

load_image() { [ -f "$1" ] || { echo "$1 is missing" >&2; return 1; }; zstd -dc "$1" | docker load -q >/dev/null; }

unpack() { [ -f "$1" ] || { echo "$1 is missing" >&2; return 1; }; mkdir -p "$2" && zstd -dc "$1" | tar -C "$2" -xf -; }

case "${1:-}" in
  tags)
    echo "playwright=$playwright"
    echo "bun=$bun"
    ;;
  fetch)
    dir=${2:?usage: browser-images.sh fetch <dir>}
    mkdir -p "$dir"
    if [ -f "$dir/bun.tar.zst" ]; then
      start "loading $bun" load_image "$dir/bun.tar.zst"
    else
      start "pulling $bun" pull_and_save "$bun" "$dir/bun.tar.zst"
    fi
    [ -f "$dir/playwright.tar.zst" ] || start "pulling $playwright" pull_and_save "$playwright" "$dir/playwright.tar.zst"
    finish
    ;;
  build)
    out=${2:?usage: browser-images.sh build <dir>}
    mkdir -p "$out"
    release=$(mktemp -d)
    for app in hub docket; do
      start "building the $app image" docker build -q -t "agentlab/$app:ci" -f "$REPO/apps/backend/docker/$app.Dockerfile" "$REPO" >/dev/null
    done
    # the images hold only the runtime: the hub's and Docket's code and the web app are this checkout's release
    start "building the release folder" "$REPO/scripts/ci/release.sh" "$release/folder"
    finish
    start "saving the images" save_built_images "$out/images.tar.zst"
    start "saving the release folder" pack "$release/folder" "$out/release.tar.zst"
    finish
    rm -rf "$release"
    ;;
  load)
    base=${2:?usage: browser-images.sh load <base> <built> <release>}
    built=${3:?usage: browser-images.sh load <base> <built> <release>}
    release=${4:?usage: browser-images.sh load <base> <built> <release>}
    start "loading $playwright" load_image "$base/playwright.tar.zst"
    start "loading $bun" load_image "$base/bun.tar.zst"
    start "loading the hub's and Docket's images" load_image "$built/images.tar.zst"
    start "unpacking the release folder" unpack "$built/release.tar.zst" "$release"
    finish
    ;;
  *)
    sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
