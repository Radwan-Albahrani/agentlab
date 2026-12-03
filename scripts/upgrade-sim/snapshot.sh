#!/bin/bash
# snapshot.sh <name>: every file people rely on (the data folder, /etc/agentlab) as path, type, mode, owner and
# sha256, into $STATE/<name>.tsv. Caches, logs and build output are left out (snapshot.skip).
set -euo pipefail
# shellcheck source=lib.sh
source "$SIM/lib.sh"
name=$1
skip=()
while read -r pattern; do
  [ -n "$pattern" ] && [ "${pattern#\#}" = "$pattern" ] && skip+=(-o -path "$pattern")
done <"$SIM/snapshot.skip"
for root in "$DATA" /etc/agentlab; do
  find "$root" -xdev \( -false "${skip[@]}" \) -prune -o \( -type f -o -type l -o -type d \) -printf '%p\t%y\t%m\t%u:%g\n'
done | sort | while IFS=$'\t' read -r path type mode owner; do
  sum=-
  # a file gone between find and here (a lock, a temp file) is not in the snapshot
  if [ "$type" = f ]; then
    sum=$(sha256sum "$path" 2>/dev/null | cut -c1-16)
    [ -n "$sum" ] || continue
  fi
  if [ "$type" = l ]; then sum=$(readlink "$path") || continue; fi
  printf '%s\t%s\t%s\t%s\t%s\n' "$path" "$type" "$mode" "$owner" "$sum"
done >"$STATE/$name.tsv"
note "snapshot $name: $(wc -l <"$STATE/$name.tsv") paths"
# each companion checkout's HEAD, which checks.sh finds again in its history
if [ "$name" = before ]; then
  for repo in "$DATA"/agents/*/workspace/companions/*/; do
    [ -d "$repo/.git" ] && printf '%s\t%s\n' "$repo" "$(git -c safe.directory='*' -C "$repo" rev-parse HEAD)"
  done >"$STATE/companion-heads.tsv"
fi
# verify-core.sh's kept files as they are now, right before the update (a running app may have changed one since the
# seed, e.g. Claude Code blanking fake tokens)
if [ "$name" = before ] && [ -f "$STATE/core/files.tsv" ]; then
  cut -f1 "$STATE/core/files.tsv" | while read -r f; do
    [ -f "$f" ] && printf '%s\t%s\t%s\n' "$f" "$(sha256sum "$f" | cut -c1-64)" "$(stat -c '%a %u:%g' "$f")"
  done >"$STATE/core/files.tsv.new"
  mv "$STATE/core/files.tsv.new" "$STATE/core/files.tsv"
fi
