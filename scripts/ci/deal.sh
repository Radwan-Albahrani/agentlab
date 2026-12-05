#!/bin/bash
# Deals paths to n shards, each to the shard with the fewest TypeScript files so far, and prints shard <me>'s. Every
# path lands in exactly one shard, new ones too. Usage: deal.sh <n> <me> <path...>
set -euo pipefail
n=$1 me=$2
shift 2
for p in "$@"; do
  echo "$(find "$p" -name node_modules -prune -o \( -name '*.ts' -o -name '*.tsx' \) -print | wc -l) $p"
done | sort -k1,1nr -k2 | awk -v n="$n" -v me="$me" '
  { b = 1; for (i = 2; i <= n; i++) if (size[i] < size[b]) b = i; size[b] += $1; if (b == me) print $2 }'
