#!/bin/sh
"true" r''':'
# agentctl's launcher: becomes cli/agentctl at cutover (that path is what /usr/local/bin/agentctl links to). It installs
# the Bun the release asks for under /opt/agentlab/bun, builds the release folder for the checkout's HEAD (plus the
# dependency upgrades' accepted overlay) under /opt/agentlab/releases, and runs agentctl from there. The first lines
# are also Python, so the last Python `agentctl update`, which runs this file with python3, carries on in sh.
set -eu

BUN_ROOT=${AGENTLAB_BUN_ROOT:-/opt/agentlab/bun}
RELEASES=${AGENTLAB_RELEASES:-/opt/agentlab/releases}
CONFIG=${AGENTLAB_CONFIG:-/etc/agentlab/cluster.toml}

say() { printf '%s\n' "agentctl: $*" >&2; }
die() {
  say "$1"
  exit "${2:-1}"
}

# The checkout: the nearest folder above this script with .bun-version (cli/ at cutover, apps/agentctl before).
here=$(dirname "$(readlink -f "$0")")
CHECKOUT=$here
while [ ! -f "$CHECKOUT/.bun-version" ]; do
  [ "$CHECKOUT" = / ] && die "no .bun-version above $here: run agentctl from its git checkout"
  CHECKOUT=$(dirname "$CHECKOUT")
done
export AGENTLAB_CHECKOUT="$CHECKOUT"

for arg in "$@"; do
  case $arg in --config=*) CONFIG=${arg#--config=} ;; esac
done
prev=
for arg in "$@"; do
  [ "$prev" = --config ] && CONFIG=$arg
  prev=$arg
done

json=no
for arg in "$@"; do [ "$arg" = --json ] && json=yes; done

# Root is needed to install Bun or build a release: through sudo like any host-changing command (privileges.ts).
need_root() {
  why=$1
  shift
  [ "$(id -u)" -eq 0 ] && return 0
  if [ "$json" = yes ] || [ ! -t 0 ]; then
    if sudo -n true 2>/dev/null; then exec sudo -n "$0" "$@"; fi
    if [ "$json" = yes ]; then
      printf '{"ok": false, "exit": 2, "error": "%s", "result": {"needs": "sudo", "command": "sudo agentctl"}, ' "$why"
      printf '"changes": [], "messages": [], "warnings": []}\n'
    fi
    die "$why: run it with sudo" 2
  fi
  exec sudo "$0" "$@"
}

# Development: run the checkout's own code with whatever Bun is on PATH.
if [ "${AGENTLAB_DEV:-}" = 1 ]; then
  exec bun "$CHECKOUT/apps/agentctl/src/main.ts" "$@"
fi

version_of() { tr -d ' \n' <"$1/.bun-version"; }

# True when Bun $1 is at least $2 (both x.y.z).
at_least() {
  [ "$(printf '%s\n%s\n' "$1" "$2" | sort -t. -k1,1n -k2,2n -k3,3n | head -n1)" = "$2" ]
}

# Bun $1 under BUN_ROOT, from its GitHub release: the checksum list's signature checked with the release key the repo
# ships, then the zip's checksum.
install_bun() {
  v=$1
  arch=x64
  [ "$(uname -m)" = aarch64 ] && arch=aarch64
  key="$CHECKOUT/cli/bun-release-key.asc"
  [ -f "$key" ] || die "no Bun release key at $key, so Bun $v can't be checked: restore it from the repo"
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  base="https://github.com/oven-sh/bun/releases/download/bun-v$v"
  for f in "bun-linux-$arch.zip" SHASUMS256.txt SHASUMS256.txt.asc; do
    curl -fsSL --proto =https -o "$tmp/$f" "$base/$f" || die "could not download $base/$f"
  done
  gpg --batch --quiet --no-default-keyring --keyring "$tmp/ring.gpg" --import "$key" 2>/dev/null ||
    die "gpg could not read $key"
  gpg --batch --quiet --no-default-keyring --keyring "$tmp/ring.gpg" --verify "$tmp/SHASUMS256.txt.asc" \
    "$tmp/SHASUMS256.txt" 2>/dev/null || die "Bun $v: the checksum list's signature does not verify"
  (cd "$tmp" && grep " bun-linux-$arch.zip\$" SHASUMS256.txt | sha256sum -c --quiet -) ||
    die "Bun $v: bun-linux-$arch.zip does not match its checksum"
  unzip -q -o "$tmp/bun-linux-$arch.zip" -d "$tmp"
  mkdir -p "$BUN_ROOT/$v"
  install -m 0755 "$tmp/bun-linux-$arch/bun" "$BUN_ROOT/$v/bun.new"
  mv -f "$BUN_ROOT/$v/bun.new" "$BUN_ROOT/$v/bun"
  rm -rf "$tmp"
  trap - EXIT
  say "installed Bun $v"
}

# Point BUN_ROOT/current at Bun $1, installing it first.
use_bun() {
  [ -x "$BUN_ROOT/$1/bun" ] || install_bun "$1"
  [ "$(readlink "$BUN_ROOT/current" 2>/dev/null || true)" = "$1" ] && return 0
  ln -sfn "$1" "$BUN_ROOT/current.new"
  mv -T "$BUN_ROOT/current.new" "$BUN_ROOT/current"
}

# The data folder: [cluster] data in cluster.toml, /srv/agentlab when it isn't set.
data_dir() {
  d=$(awk '
    /^[[:space:]]*\[/ { inside = ($0 ~ /^[[:space:]]*\[cluster\][[:space:]]*(#.*)?$/) }
    inside && /^[[:space:]]*data[[:space:]]*=/ { sub(/^[^=]*=[[:space:]]*"/, ""); sub(/".*/, ""); print; exit }
  ' "$CONFIG" 2>/dev/null || true)
  printf '%s\n' "${d:-/srv/agentlab}"
}

# The accepted overlay (the dependency upgrades', apps/host deps), when it was made against HEAD's lock.
OVERLAY="$(data_dir)/state/deps/overlay"
lock_sum=$(git -C "$CHECKOUT" show HEAD:bun.lock 2>/dev/null | sha256sum | cut -c1-64)
overlay_sum=none
if [ -f "$OVERLAY/overlay.json" ] && grep -q "\"baseLock\": *\"$lock_sum\"" "$OVERLAY/overlay.json"; then
  overlay_sum=$(sha256sum "$OVERLAY/overlay.json" | cut -c1-12)
fi
commit=$(git -C "$CHECKOUT" rev-parse HEAD 2>/dev/null) || die "$CHECKOUT is not a git checkout"
name="$commit-$overlay_sum"

# Build the release for HEAD (and the overlay) when current is another one: someone pulled, or upgrades were accepted.
if [ "$(readlink "$RELEASES/current" 2>/dev/null || true)" != "$name" ] || [ ! -x "$BUN_ROOT/current/bun" ]; then
  need_root "agentctl's release for ${commit%"${commit#????????????}"} is not built yet" "$@"
  mkdir -p "$RELEASES" "$BUN_ROOT"
  exec 9>"$RELEASES/.lock"
  flock 9
  if [ ! -f "$RELEASES/$name/.built" ]; then
    rm -rf "$RELEASES/$name.tmp"
    mkdir -p "$RELEASES/$name.tmp"
    git -C "$CHECKOUT" archive HEAD | tar -x -C "$RELEASES/$name.tmp"
    if [ "$overlay_sum" != none ]; then
      (cd "$OVERLAY" && find . -type f ! -name overlay.json -print) | while read -r rel; do
        mkdir -p "$(dirname "$RELEASES/$name.tmp/$rel")"
        cp -f "$OVERLAY/$rel" "$RELEASES/$name.tmp/$rel"
      done
    fi
    floor=$(version_of "$CHECKOUT")
    wanted=$(version_of "$RELEASES/$name.tmp")
    at_least "$wanted" "$floor" || wanted=$floor
    use_bun "$wanted"
    (cd "$RELEASES/$name.tmp" && "$BUN_ROOT/current/bun" install --frozen-lockfile --production --silent) ||
      die "bun install failed in $RELEASES/$name.tmp"
    touch "$RELEASES/$name.tmp/.built"
    rm -rf "$RELEASES/$name"
    mv "$RELEASES/$name.tmp" "$RELEASES/$name"
  fi
  use_bun "$(version_of "$RELEASES/$name")"
  ln -sfn "$name" "$RELEASES/current.new"
  mv -T "$RELEASES/current.new" "$RELEASES/current"
  # current and the two releases used before it stay, so a rollback is only a re-link; never through the current link
  touch "$RELEASES/$name"
  find "$RELEASES" -mindepth 1 -maxdepth 1 -type d -name '*.tmp' -exec rm -rf {} +
  find "$RELEASES" -mindepth 1 -maxdepth 1 -type d ! -name "$name" -printf '%T@ %p\n' | sort -rn | tail -n +3 |
    cut -d' ' -f2- | while read -r old; do rm -rf "$old"; done
  flock -u 9
fi

exec "$BUN_ROOT/current/bun" "$RELEASES/current/apps/agentctl/src/main.ts" "$@"
# never reached by sh; Python runs what follows (the last Python update, and units not re-rendered yet, run this file
# with python3): it hands over to sh, so they carry on into the TypeScript agentctl
: <<'PYTHON'
'''
import os
import sys

os.execv('/bin/sh', ['/bin/sh', os.path.abspath(sys.argv[0]), *sys.argv[1:]])
PYTHON
